// Review round 3: nothing may follow the value; roots that are not objects (or arrays of objects)
// are read with no preamble; inert bracket groups in a preamble (rule R); fences of backticks or
// tildes; underflowing numbers; and the third reviewer's probes as a table.
import { describe, expect, it } from 'vitest';
import { EXTRACT_LIMITS, extractJson, salvageArray } from '../../src/index.ts';

const F = '```';
const OBJECT = { preamble: true } as const;
const STRICT = { preamble: false } as const;
type Opts = { readonly preamble: boolean };

const value = (text: string, opts: Opts = OBJECT) => {
  const out = extractJson(text, opts);
  if (!out.ok) throw new Error(`no value: ${out.reason}`);
  return out.value;
};
const reason = (text: string, opts: Opts = OBJECT) => {
  const out = extractJson(text, opts);
  if (out.ok) throw new Error(`expected no value, got ${JSON.stringify(out.value)}`);
  return out.reason;
};

describe('nothing but whitespace may follow the value', () => {
  it('prose after a bare value is a miss', () => {
    expect(reason('{"match": true}\n\nLet me know if you need anything else.')).toBe('ambiguous');
    expect(reason('Draft: {"match": true}\nWait: it is the 2m version, so not a match.')).toBe(
      'ambiguous',
    );
    expect(reason('{"a":1};')).toBe('ambiguous');
    expect(reason('Answer: {"t": "Cable [2m] {x}"} done')).toBe('ambiguous');
  });

  it('anything after the closing fence is a miss', () => {
    expect(reason(`Here you go:\n${F}json\n{"a": 1}\n${F}\nHope this helps!`)).toBe('ambiguous');
    expect(reason(`Example:\n${F}json\n{"value": true}\n${F}\nMy answer: false`)).toBe('ambiguous');
    expect(reason(`${F}json\n{"a":1}\n${F}\n\nExplanation: l1 matches.`)).toBe('ambiguous');
  });

  it('whitespace after is fine', () => {
    expect(value('Here: {"a": 1}  \n\n ')).toEqual({ a: 1 });
    expect(value(`Here:\n${F}json\n{"a": 1}\n${F}\n  \n`)).toEqual({ a: 1 });
  });
});

describe('a root that is not an object is read with no preamble', () => {
  it('only the whole text, or one fence with nothing but whitespace outside it', () => {
    expect(value('true', STRICT)).toBe(true);
    expect(value('{"value": "exact"}', STRICT)).toEqual({ value: 'exact' });
    expect(value(`${F}json\n{"value": true}\n${F}`, STRICT)).toEqual({ value: true });
    expect(value(`  ${F}\n[1, 2]\n  ${F}  `, STRICT)).toEqual([1, 2]);
  });

  it('prose before the value is a miss', () => {
    expect(reason('Answer: {"value": true}', STRICT)).toBe('ambiguous');
    expect(reason(`Here:\n${F}json\n{"value": true}\n${F}`, STRICT)).toBe('ambiguous');
    expect(reason('The second listing matches the request [1]', STRICT)).toBe('ambiguous');
    expect(reason('The second listing matches the request [1].', STRICT)).toBe('ambiguous');
    expect(reason('The answer is true', STRICT)).toBe('not_json');
  });
});

describe('rule R: inert square-bracket groups in a preamble', () => {
  it('are ignored before an object value', () => {
    const v = '{"match": true}';
    for (const pre of [
      'Listing l1 "Cable [2m]" matches.',
      'Based on [the listing](https://x.y/l1):',
      '- [x] l1 matches',
      'See [note 2] and [Größe M].',
      `[${'a'.repeat(40)}]`,
    ]) {
      expect({ pre, got: value(`${pre}\n${v}`) }).toEqual({ pre, got: { match: true } });
      expect({ pre, got: value(`${pre}\n${F}json\n${v}\n${F}`) }).toEqual({
        pre,
        got: { match: true },
      });
    }
  });

  it('are not inert without a letter, with a JSON character, as a literal word, or too long', () => {
    const v = '{"match": true}';
    for (const pre of [
      '- [ ] l2 matches',
      'see [1]',
      'Format: [null]',
      'Example [True]',
      'like [ false ]',
      'or [NaN]',
      '[None]',
      'a ["x"]',
      "a ['x']",
      'a [x: y]',
      'a [x, y]',
      'a [x {y}]',
      `[${'a'.repeat(41)}]`,
      'a [two\nlines]',
      'Use {curly} braces',
      'a ] b',
    ]) {
      expect({ pre, got: reason(`${pre}\n${v}`) }).toEqual({ pre, got: 'ambiguous' });
    }
  });

  it('do not apply with no preamble allowed, nor after the value', () => {
    expect(reason('Cable [2m]: {"value": true}', STRICT)).toBe('ambiguous');
    expect(reason('{"match": true}\nNote: the [2m] version.')).toBe('ambiguous');
  });
});

describe('fences', () => {
  it('of backticks or tildes, three or more, closed by the same marker', () => {
    expect(value('~~~json\n{"a":1}\n~~~')).toEqual({ a: 1 });
    expect(value('````json\n{"a":1}\n````')).toEqual({ a: 1 });
    expect(value('~~~~\n{"a":1}\n~~~~', STRICT)).toEqual({ a: 1 });
    expect(reason('````json\n{"a":1}\n```')).toBe('ambiguous');
    expect(reason('~~~json\n{"a":1}\n```')).toBe('ambiguous');
  });

  it('a fence that is not closed, or closed with text, is a miss', () => {
    expect(reason(`${F}json\n{"a":1}`)).toBe('ambiguous');
    expect(reason(`${F}json\n{"a":1}\n${F} done`)).toBe('ambiguous');
    expect(reason('~~~json\n{"a":1}')).toBe('ambiguous');
  });

  it('with CRLF line ends, and indented', () => {
    expect(value(`Here:\r\n${F}json\r\n{"a":1}\r\n${F}\r\n`)).toEqual({ a: 1 });
    expect(value(`1. Result:\n   ${F}json\n   {"a":1}\n   ${F}`)).toEqual({ a: 1 });
  });
});

describe('numbers that underflow', () => {
  it('a non-zero literal below the normal range is refused', () => {
    for (const n of ['1e-400', '2e-324', '-3e-320', '1e-310']) {
      expect({ n, r: reason(`{"a": ${n}}`) }).toEqual({ n, r: 'inexact_number' });
    }
  });

  it('zero in any form, and small normal numbers, are fine', () => {
    expect(value('{"a": 0e-500, "b": 0.000, "c": 2.3e-308, "d": -1e-5}')).toEqual({
      a: 0,
      b: 0,
      c: 2.3e-308,
      d: -1e-5,
    });
  });
});

describe('the third reviewer probes, as a table', () => {
  const read: [string, string, unknown][] = [
    ['json string containing object', JSON.stringify('{"match": true}'), '{"match": true}'],
    ['BOM', '﻿{"a":1}', { a: 1 }],
    ['nbsp around', ' {"a":1} ', { a: 1 }],
    ['fence in json string', `{"a": "${F}"}`, { a: F }],
    ['closing fence trailing spaces', `${F}json\n{"a":1}\n${F}   `, { a: 1 }],
    ['inline triple backtick in prose', `Use ${F}json${F} format: {"a":1}`, { a: 1 }],
    ['citation trailing (object reading)', 'The listing matches [1]', [1]],
    ['1.50', '{"a":1.50}', { a: 1.5 }],
    ['1e5', '{"a":1e5}', { a: 100000 }],
    ['15 digits', '{"a":123456789012345}', { a: 123456789012345 }],
    ['trailing zeros', '{"a":123450000000000}', { a: 123450000000000 }],
    ['__proto__ key', '{"__proto__":{"x":1},"a":1}', JSON.parse('{"__proto__":{"x":1},"a":1}')],
    [
      'depth 64',
      `${'['.repeat(64)}${']'.repeat(64)}`,
      JSON.parse(`${'['.repeat(64)}${']'.repeat(64)}`),
    ],
  ];
  for (const [label, text, expected] of read) {
    it(`reads: ${label}`, () => expect(value(text)).toEqual(expected));
  }

  const missed: [string, string, string][] = [
    ['echo in quoted prose', 'The format is "{...}". {"match": true}', 'ambiguous'],
    ['citation [1] before prose', '[1] The listing matches the request.', 'ambiguous'],
    ['scalar true in prose', 'The answer is true.', 'not_json'],
    ['two values lines', '{"a":1}\n{"a":2}', 'ambiguous'],
    ['fence in a string, prose after', `Here: {"a": "x\\n${F}json"} ok`, 'ambiguous'],
    ['fence lang with bracket', `${F}json {x}\n{"a":1}\n${F}`, 'ambiguous'],
    ['two fences one empty', `${F}\n${F}\n{"a":1}`, 'ambiguous'],
    ['fence-like line in prose', `Note:\n${F}\n{"a":1}`, 'ambiguous'],
    // A-2: was read as 1.23456789012345e23; an integer beyond 2^53 - 1 is now invalid.
    ['trailing zeros past 2^53', '{"a":123456789012345000000000}', 'inexact_number'],
    ['NaN', '{"a": NaN}', 'ambiguous'],
    ['comment', '{"a": 1 // c\n}', 'ambiguous'],
    ['True', '{"a": True}', 'ambiguous'],
    ['single quotes', "{'a': 1}", 'ambiguous'],
    ['trailing comma', '{"a": 1,}', 'ambiguous'],
    ['escaped dup key', '{"a":1,"\\u0061":2}', 'duplicate_key'],
    ['dup __proto__', '{"__proto__":1,"__proto__":2}', 'duplicate_key'],
    ['escaped quote dup', '{"a\\"b":1,"a\\u0022b":2}', 'duplicate_key'],
    ['dup key after array', '{"x":[1,{"a":1}],"x":2}', 'duplicate_key'],
    ['dup key after object', '{"a":{"b":1},"a":2}', 'duplicate_key'],
    ['dup key in array element', '[{"a":1,"a":1}]', 'duplicate_key'],
    ['leading zeros 16 significant', '{"a":0.000000000000000001234567890123456}', 'inexact_number'],
    ['16 digits', '{"a":1234567890123456}', 'inexact_number'],
    ['1E400', '{"a":1E400}', 'inexact_number'],
    ['17 significant', '{"a":1.0000000000000001}', 'inexact_number'],
    ['depth 65', `${'['.repeat(65)}${']'.repeat(65)}`, 'too_deep'],
  ];
  for (const [label, text, expected] of missed) {
    it(`misses: ${label}`, () => expect(reason(text)).toBe(expected));
  }

  it('NFC and NFD keys are different keys', () => {
    expect(value('{"é":1,"é":2}')).toEqual({ é: 1, é: 2 });
  });

  it('stays fast on the timing probes', () => {
    const N = EXTRACT_LIMITS.maxChars;
    const deep = (n: number) => '['.repeat(n) + ']'.repeat(n);
    for (const text of [
      '['.repeat(N),
      deep(N / 2),
      `x ${'['.repeat(N - 200)}`,
      `"${'\\"'.repeat(131_000)}"`,
      `{"a":"${'\\u0041'.repeat(43_000)}"}`,
      `{${Array.from({ length: 20000 }, (_, i) => `"k${i}":1`).join(',')}}`,
      'a\n'.repeat(131_000),
      `[${'1,'.repeat(130_000)}`,
      `[${'[1],'.repeat(65_000)}`,
      `x [ab] ${'[cd] '.repeat(50_000)}{"a":1}`,
    ]) {
      const started = performance.now();
      extractJson(text);
      salvageArray(text);
      expect(performance.now() - started).toBeLessThan(400);
    }
  });
});
