// Batches (S§5.7 "bare `[]` and truncated batches are detected"): the per-id check of an answer,
// and the salvage of the complete items of an array cut off at the output cap: every element it
// gives is one the model wrote complete, in order, in the one array the ladder asked for.
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { checkBatch, extractJson, salvageArray } from '../../src/index.ts';

const Verdict = z.object({ id: z.string(), verdict: z.enum(['exact', 'substitute', 'different']) });
const spec = { item: Verdict, idKey: 'id', ids: ['a', 'b', 'c'] } as const;
const v = (id: string, verdict = 'exact') => ({ id, verdict });

describe('checkBatch', () => {
  it('keeps one valid item per id asked, in the order asked', () => {
    const check = checkBatch(spec, [v('c'), v('a', 'different'), v('b')]);
    expect([...check.items.keys()]).toEqual(['a', 'b', 'c']);
    expect(check.items.get('a')).toEqual(v('a', 'different'));
    expect(check.missing).toEqual([]);
    expect(check.issues).toEqual([]);
  });

  it('reports a bare [] as every id missing', () => {
    const check = checkBatch(spec, []);
    expect(check.items.size).toBe(0);
    expect(check.missing).toEqual(['a', 'b', 'c']);
  });

  it('reports a short answer per missing id', () => {
    expect(checkBatch(spec, [v('a'), v('c')]).missing).toEqual(['b']);
  });

  it('drops and reports an unknown id, bounded, its description free of it', () => {
    const long = `zz${'z'.repeat(500)}`;
    const check = checkBatch(spec, [v('a'), v('b'), v('c'), v(long)]);
    expect(check.missing).toEqual([]);
    expect(check.items.has(long)).toBe(false);
    expect(check.issues).toHaveLength(1);
    expect(check.issues[0]).toMatchObject({ kind: 'unknown_id', index: 3, answer: 'first' });
    expect(check.issues[0]?.id?.length).toBeLessThanOrEqual(64);
    expect(check.issues[0]?.description).not.toContain('zzz');
  });

  it('labels its issues with the answer they are about', () => {
    const check = checkBatch(spec, [v('x')], 'repair');
    expect(check.issues[0]?.answer).toBe('repair');
  });

  it('keeps one copy of an id given twice alike, and reports it as repeated', () => {
    const check = checkBatch(spec, [v('a'), v('b'), v('a'), v('c')]);
    expect(check.items.get('a')).toEqual(v('a'));
    expect(check.missing).toEqual([]);
    expect(check.issues).toEqual([expect.objectContaining({ kind: 'repeated_id', id: 'a' })]);
  });

  it('decides likeness on the elements as sent, keys in any order', () => {
    const check = checkBatch(spec, [
      { id: 'a', verdict: 'exact' },
      { verdict: 'exact', id: 'a' },
    ]);
    expect(check.items.get('a')).toEqual(v('a'));
    const extra = checkBatch(spec, [v('a'), { ...v('a'), note: 'stripped by zod' }]);
    expect(extra.items.has('a')).toBe(false);
  });

  it('never compares parsed outputs: a BigInt or Set output neither throws nor looks alike', () => {
    const big = {
      item: z.object({ id: z.string(), n: z.string().transform(BigInt) }),
      idKey: 'id',
      ids: ['a'],
    };
    const alike = checkBatch(big, [
      { id: 'a', n: '1' },
      { id: 'a', n: '1' },
    ]);
    expect(alike.items.get('a')).toEqual({ id: 'a', n: 1n });
    const tags = {
      item: z.object({ id: z.string(), tags: z.array(z.string()).transform((t) => new Set(t)) }),
      idKey: 'id',
      ids: ['a'],
    };
    const differ = checkBatch(tags, [
      { id: 'a', tags: ['x'] },
      { id: 'a', tags: ['y'] },
    ]);
    expect(differ.items.has('a')).toBe(false);
    expect(differ.issues).toEqual([expect.objectContaining({ kind: 'duplicate_id', id: 'a' })]);
  });

  it('keeps neither copy of an id given twice differently', () => {
    const check = checkBatch(spec, [v('a'), v('b'), v('a', 'different'), v('c')]);
    expect(check.items.has('a')).toBe(false);
    expect(check.missing).toEqual(['a']);
    expect(check.issues).toEqual([expect.objectContaining({ kind: 'duplicate_id', id: 'a' })]);
  });

  it('keeps neither copy when one of two copies is invalid', () => {
    const check = checkBatch(spec, [v('a'), v('a', 'maybe'), v('b'), v('c')]);
    expect(check.missing).toEqual(['a']);
  });

  it('reports an invalid item with its id and zod path, and the id as missing', () => {
    const check = checkBatch(spec, [v('a'), v('b', 'maybe'), v('c')]);
    expect(check.missing).toEqual(['b']);
    const issue = check.issues.find((i) => i.kind === 'invalid_item');
    expect(issue).toMatchObject({ id: 'b', index: 1 });
    expect(issue?.description).toContain('verdict');
  });

  it('reports an item with no readable id by its index', () => {
    const check = checkBatch(spec, [v('a'), { verdict: 'exact' }, 7, v('b'), v('c')]);
    expect(check.missing).toEqual([]);
    expect(check.issues.map((i) => [i.kind, i.id, i.index])).toEqual([
      ['invalid_item', null, 1],
      ['invalid_item', null, 2],
    ]);
  });

  it('reads ids named like prototype properties as plain ids', () => {
    const ids = ['__proto__', 'constructor', 'toString'];
    const check = checkBatch({ ...spec, ids }, [
      v('__proto__'),
      v('constructor', 'different'),
      v('toString'),
      v('hasOwnProperty'),
    ]);
    expect([...check.items.values()]).toEqual([
      v('__proto__'),
      v('constructor', 'different'),
      v('toString'),
    ]);
    expect(check.issues.map((i) => i.kind)).toEqual(['unknown_id']);
  });

  it('refuses ids asked twice: a caller bug', () => {
    expect(() => checkBatch({ ...spec, ids: ['a', 'a'] }, [])).toThrow(/twice/);
  });
});

describe('salvageArray', () => {
  it('keeps the items before a cut inside a string, a nested object, or between items', () => {
    expect(salvageArray('[{"id":"a","v":1},{"id":"b","note":"hel')).toEqual([{ id: 'a', v: 1 }]);
    expect(salvageArray('[{"id":"a","x":{"y":1}},{"id":"b","x":{"y":')).toEqual([
      { id: 'a', x: { y: 1 } },
    ]);
    expect(salvageArray('[{"id":"a"},{"id":"b"},')).toEqual([{ id: 'a' }, { id: 'b' }]);
    expect(salvageArray('[{"id":"a"},{"id":"b"}')).toEqual([{ id: 'a' }, { id: 'b' }]);
    expect(salvageArray('[{"id":"a"},\n  ')).toEqual([{ id: 'a' }]);
  });

  it('keeps nothing when the cut falls right after [', () => {
    expect(salvageArray('[')).toEqual([]);
    expect(salvageArray('{"items": [\n  ')).toEqual([]);
  });

  it('is not fooled by brackets, braces and escaped quotes in strings', () => {
    expect(salvageArray(String.raw`[{"id":"a","t":"]}\"[{"},{"id":"b","t":"\"]`)).toEqual([
      { id: 'a', t: ']}"[{' },
    ]);
  });

  it('reads the wrapper only when its first key is `items` holding an array', () => {
    expect(salvageArray('{"items":[{"id":"a"},{"id":"b"')).toEqual([{ id: 'a' }]);
    expect(salvageArray('{"verdicts": [{"id":"a"}, {"id":')).toEqual([]);
    expect(salvageArray('{"notes":[{"id":"a","match":true}],"items":[{"id":"a"},')).toEqual([]);
    expect(salvageArray('{"meta":{"items":[{"id":"x"}]},"items":[{"id":"a"},')).toEqual([]);
    expect(salvageArray('{"items":{"a":[1,2')).toEqual([]);
  });

  it('reads after an opening fence line only, never after prose', () => {
    expect(salvageArray('```json\n[{"id":"a"},{"id":')).toEqual([{ id: 'a' }]);
    expect(salvageArray('```json\n{"items":[{"id":"a"},{"id":')).toEqual([{ id: 'a' }]);
    expect(salvageArray('Here they are:\n```json\n[{"id":"a"},{"id":')).toEqual([]);
    expect(salvageArray('Here: [{"id":"a"},{"id":')).toEqual([]);
    expect(salvageArray('a [x {"items":[{"id":"a"},')).toEqual([]);
  });

  it('gives nothing after a syntax error anywhere before the end of the text', () => {
    expect(salvageArray('[{"id":"a"}, oops, {"id":"b"')).toEqual([]);
    expect(salvageArray('[{"id":"a"} {"id":"b"}, {"id":"c"')).toEqual([]);
    expect(salvageArray('[{"id":"a"},,{"id":"b"},')).toEqual([]);
    expect(salvageArray('[{"id":"a"},{"id":"b",},{"id":"c"')).toEqual([]);
    expect(salvageArray("[{'id':'a'},{")).toEqual([]);
    expect(salvageArray('[{"id":"a","t":"x\ny"},{')).toEqual([]);
  });

  it('gives nothing when anything but the wrapper close follows the array close', () => {
    const dup = '{"items":[{"id":"a","match":true}],"items":[{"id":"a","match":false},{"id":"b"';
    expect(salvageArray(dup)).toEqual([]);
    expect(salvageArray('[{"id":"a"}] and [{"id":"b"},')).toEqual([]);
    expect(salvageArray('[{"id":"a"}]\n')).toEqual([{ id: 'a' }]);
    expect(salvageArray('{"items":[{"id":"a"}]}')).toEqual([{ id: 'a' }]);
    expect(salvageArray('{"items":[{"id":"a"}],"notes":[1]}')).toEqual([]);
  });

  it('gives nothing for an element with a number past 15 digits or a key given twice', () => {
    const big = '{"items":[{"id":"a","match":true},{"n":9007199254740993},{"id":"b","match":true}';
    expect(salvageArray(big)).toEqual([]);
    expect(salvageArray('[{"id":"a","id":"b"},{"id":"c"},')).toEqual([]);
  });

  it('keeps a scalar item only once a delimiter follows it', () => {
    expect(salvageArray('[1, 2, 3')).toEqual([1, 2]);
    expect(salvageArray('[1, 2, -')).toEqual([1, 2]);
    expect(salvageArray('[1, 2, 3\n')).toEqual([1, 2, 3]);
    expect(salvageArray('["a", "b", "c"')).toEqual(['a', 'b', 'c']);
    expect(salvageArray('[true, nul')).toEqual([true]);
    expect(salvageArray('[{"id":"a","score":1')).toEqual([]);
  });

  it('finds nothing where there is no array, and stops at the depth bound', () => {
    expect(salvageArray('I cannot help with that.')).toEqual([]);
    expect(salvageArray('{"id":"a"}')).toEqual([]);
    expect(salvageArray('')).toEqual([]);
    expect(salvageArray(`[{"id":"a"},${'['.repeat(200)}`)).toEqual([]);
    expect(salvageArray(`[{"id":"a"},${'['.repeat(62)}`)).toEqual([{ id: 'a' }]);
    expect(salvageArray(`[{"id":"a"},${'['.repeat(70)}1${']'.repeat(70)},`)).toEqual([]);
  });

  it('the reviewer reproductions (round 2)', () => {
    const draft =
      'I considered [{"id":"a","match":true}, and then decided:\n[{"id":"a","match":false}, {"id":"b",';
    expect(salvageArray(draft)).toEqual([]);
    expect(salvageArray('[{"id":"a"}')).toEqual([{ id: 'a' }]);
    const misaligned =
      'Listing "cable [2m" judged:\n[{"id":"a","ok":false,"note":"x ] [{\\"id\\":\\"b\\"';
    expect(salvageArray(misaligned)).toEqual([]);
  });
});

// ---- Properties ----

let seed = 12345;
const rnd = () => {
  seed = (seed * 1103515245 + 12345) & 0x7fffffff;
  return seed / 0x7fffffff;
};
const pick = <T>(a: readonly T[]): T => a[Math.floor(rnd() * a.length)] as T;
const STR = ['a', 'é', '😀', '\\', '"', '\n', '\u0001', '{', ']', ',', ' ', 'x', 'items', '`'];
function genValue(depth: number): unknown {
  switch (Math.floor(rnd() * (depth > 3 ? 5 : 7))) {
    case 0:
      return Math.floor(rnd() * 2000) - 1000;
    case 1:
      return Math.round(rnd() * 10000) / 100;
    case 2:
      return pick([true, false, null]);
    case 3:
    case 4:
      return Array.from({ length: Math.floor(rnd() * 6) }, () => pick(STR)).join('');
    case 5:
      return Array.from({ length: Math.floor(rnd() * 4) }, () => genValue(depth + 1));
    default: {
      const o: Record<string, unknown> = {};
      for (let i = 0; i < Math.floor(rnd() * 4); i++) o[`k${i}${pick(STR)}`] = genValue(depth + 1);
      return o;
    }
  }
}

const isRecord = (x: unknown): x is Record<string, unknown> =>
  typeof x === 'object' && x !== null && !Array.isArray(x);

/** What a full parse gives the ladder (rule A, then rule B's unwrap), written out here. */
function fullItems(text: string): unknown[] | null {
  const read = extractJson(text);
  if (!read.ok) return null;
  let value = read.value;
  if (isRecord(value) && Object.keys(value).length === 1 && Object.hasOwn(value, 'items')) {
    value = value.items;
  }
  return Array.isArray(value) ? value : null;
}

const isPrefix = (got: unknown[], of: readonly unknown[]) =>
  got.length <= of.length && got.every((g, i) => JSON.stringify(g) === JSON.stringify(of[i]));

describe('salvageArray, property', () => {
  it('13 renderings at every cut: elements come from the asked array, a prefix of the full parse', () => {
    let checked = 0;
    const bad: string[] = [];
    for (let t = 0; t < 120; t++) {
      const arr = Array.from({ length: 1 + Math.floor(rnd() * 5) }, () => genValue(0));
      const decoy = [{ id: 'i0', match: true, note: 'decoy' }];
      const d = JSON.stringify(decoy);
      const ind = rnd() < 0.5 ? 2 : undefined;
      const a = JSON.stringify(arr, null, ind);
      // [label, text, the array the ladder asks for (null: no cut may give anything), where
      // that array closes (every cut past it gives nothing)]
      const forms: [string, string, readonly unknown[] | null][] = [
        ['bare', a, arr],
        ['bare-compact', JSON.stringify(arr), arr],
        ['wrap', JSON.stringify({ items: arr }, null, ind), arr],
        ['wrap-compact', JSON.stringify({ items: arr }), arr],
        ['decoy-before', `{"notes":${d},"items":${a}}`, null],
        ['decoy-after', `{"items":${a},"notes":${d}}`, arr],
        ['decoy-nested', `{"meta":{"items":${d}},"items":${a}}`, null],
        ['fenced', `Here:\n\`\`\`json\n${a}\n\`\`\`\nDone.`, null],
        ['prose', `The verdicts follow. ${a}`, null],
        ['prose-stray', `The listing "cable [2m" fits. ${a}`, null],
        ['prose-draft', `Draft [${JSON.stringify(decoy[0])}, hmm. ${a}`, null],
        ['dup-items', `{"items":${d},"items":${a}}`, decoy],
        ['wrap-fenced', `\`\`\`json\n${JSON.stringify({ items: arr })}\n\`\`\``, arr],
      ];
      for (const [label, text, asked] of forms) {
        const full = fullItems(text);
        // Past the asked array's close and the comma after it, a cut gives nothing.
        const after =
          label === 'decoy-after'
            ? text.lastIndexOf('],"notes"') + 2
            : label === 'dup-items'
              ? text.indexOf('],"items"') + 2
              : text.length + 1;
        for (let cut = 0; cut <= text.length; cut++) {
          const got = salvageArray(text.slice(0, cut));
          checked++;
          const fromAsked =
            asked === null || cut >= after ? got.length === 0 : isPrefix(got, asked);
          const prefixOfFull = full === null || isPrefix(got, full);
          if ((!fromAsked || !prefixOfFull) && bad.length < 3) {
            const shown = JSON.stringify(text.slice(0, cut));
            bad.push(`${label} cut=${cut} ${shown} => ${JSON.stringify(got)}`);
          }
        }
        if (label === 'decoy-after' || label === 'dup-items') expect(full).toBeNull();
      }
    }
    expect(bad).toEqual([]);
    expect(checked).toBeGreaterThan(50_000);
  });

  it('a syntax error between elements gives nothing at every cut past it', () => {
    for (let t = 0; t < 200; t++) {
      const arr = Array.from({ length: 2 + Math.floor(rnd() * 4) }, () => ({
        id: `i${t}`,
        v: genValue(1),
      }));
      const text = JSON.stringify(arr);
      const bounds: number[] = [];
      let at = 1;
      for (const el of arr) {
        at += JSON.stringify(el).length;
        bounds.push(at);
        at += 1;
      }
      const where = pick(bounds.slice(0, -1));
      const broken = `${text.slice(0, where)} oops${text.slice(where)}`;
      for (let cut = where + 2; cut <= broken.length; cut++) {
        expect({ t, cut, got: salvageArray(broken.slice(0, cut)) }).toEqual({ t, cut, got: [] });
      }
    }
  });
});

describe('salvageArray, review round 3: a closed array with a bracket-free tail', () => {
  it('a cut in a courtesy line, or inside the closing fence, keeps the whole array', () => {
    const items = [{ id: 'a' }, { id: 'b' }];
    expect(salvageArray('{"items":[{"id":"a"},{"id":"b"}]}\nLet me kn')).toEqual(items);
    expect(salvageArray('[{"id":"a"},{"id":"b"}]\nHope this he')).toEqual(items);
    expect(salvageArray('```json\n[{"id":"a"},{"id":"b"}]\n``')).toEqual(items);
    expect(salvageArray('~~~json\n{"items":[{"id":"a"},{"id":"b"}]}\n~~~\nDone')).toEqual(items);
    expect(salvageArray('{"items":[{"id":"a"},{"id":"b"}]} trailing')).toEqual(items);
    expect(salvageArray('{"items":[{"id":"a"},{"id":"b"}]\n')).toEqual(items);
  });

  it('a bracket after the close still gives nothing', () => {
    expect(salvageArray('[{"id":"a"}]\nSee [1]')).toEqual([]);
    expect(salvageArray('{"items":[{"id":"a"}]}}')).toEqual([]);
    expect(salvageArray('[{"id":"a"}]}')).toEqual([]);
    expect(salvageArray('{"items":[{"id":"a"}]} and {"x":1')).toEqual([]);
    expect(salvageArray('{"items":[{"id":"a"}],"n":1')).toEqual([]);
  });
});

describe('salvageArray, the third reviewer probes', () => {
  const table: [string, string, unknown[]][] = [
    ['number last token', '[{"id":"a","score":12', []],
    ['scalar array 3', '[1, 2, 3', [1, 2]],
    ['scalar array 3,', '[1, 2, 3,', [1, 2, 3]],
    ['true cut', '[true, tr', [true]],
    ['true complete no follow', '[true, true', [true]],
    ['null', '[null, null ', [null, null]],
    [
      'string with },{',
      '[{"id":"a","n":"x"},{"id":"b","n":"},{\\"id\\":\\"c',
      [{ id: 'a', n: 'x' }],
    ],
    ['element closing brace', '[{"id":"a"},{"id":"b"}', [{ id: 'a' }, { id: 'b' }]],
    ['ws before items', '{ \n "items" : [ {"id":"a"} , {"id":', [{ id: 'a' }]],
    ['escaped items key', '{"\\u0069tems":[{"id":"a"},', []],
    ['nested items', '[{"items":[{"id":"x"}]},{"id":', [{ items: [{ id: 'x' }] }]],
    ['prose first', 'Here:\n[{"id":"a"},', []],
    ['first key not items', '{"notes":[], "items":[{"id":"a"},', []],
    ['dup items cut in second', '{"items":[{"id":"a"}],"items":[{"id":"b"},{"id"', []],
    ['dup key element', '[{"id":"a","id":"b"},{"id"', []],
    ['16 digits element', '[{"id":"a","n":1234567890123456},{"id"', []],
    ['cut inside escape', '[{"id":"a"},{"id":"b\\', [{ id: 'a' }]],
    ['fence no newline', '```', []],
    ['BOM start', '﻿[{"id":"a"},{', [{ id: 'a' }]],
    ['NBSP between', '[{"id":"a"}, {"id":"b"}', []],
    ['minus cut', '[1, -', [1]],
    ['raw control in string', '[{"id":"a\u0001"},', []],
    ['single quote', "[{'id':'a'},", []],
    ['items null', '{"items":null', []],
    ['items object', '{"items":{"a":1}', []],
    ['underflow element', '[{"id":"a","n":1e-400},{', []],
  ];
  for (const [label, text, expected] of table) {
    it(label, () => expect(salvageArray(text)).toEqual(expected));
  }
});

describe('salvageArray, property: every cut equals the complete elements (seeded)', () => {
  it('600 arrays in six forms, with a tail after the close', () => {
    let s = 77;
    const next = () => {
      s = (s * 1103515245 + 12345) & 0x7fffffff;
      return s / 0x7fffffff;
    };
    const int = (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1));
    const one = <T>(xs: readonly T[]) => xs[int(0, xs.length - 1)] as T;
    type El = { text: string; scalar: boolean };
    const element = (depth = 0): El => {
      switch (int(0, depth > 1 ? 4 : 7)) {
        case 0:
          return { text: String(int(0, 999)), scalar: true };
        case 1:
          return { text: one(['true', 'false', 'null', '-1.5', '1e3', '0']), scalar: true };
        case 2:
          return {
            text: JSON.stringify(one(['x', '},{', '"]}', '\\', 'a\nb', '{"id":"z"}', '```'])),
            scalar: false,
          };
        case 3:
          return { text: `{"id":"i${int(0, 9)}","n":"},{\\"id\\":\\"q\\"}"}`, scalar: false };
        case 4:
          return { text: `{"id":"a","score":${int(1, 99999)}}`, scalar: false };
        case 5:
          return {
            text: `[${Array.from({ length: int(0, 3) }, () => element(depth + 1).text).join(', ')}]`,
            scalar: false,
          };
        case 6:
          return {
            text: `{"items":[${Array.from({ length: int(0, 2) }, () => element(depth + 1).text).join(',')}],"ok":${one(['true', '12'])}}`,
            scalar: false,
          };
        default:
          return { text: '{ "id" : "b" ,\n "v" : [ 1 , 2 ] }', scalar: false };
      }
    };
    const forms = ['bare', 'wrap', 'wrap-spaced', 'fence-bare', 'fence-wrap', 'crlf-wrap'] as const;
    let cuts = 0;
    const bad: string[] = [];
    for (let b = 0; b < 600; b++) {
      const form = one(forms);
      const els = Array.from({ length: int(0, 6) }, () => element());
      const sep = () => one([',', ', ', ',\n  ', ' ,', ',\r\n']);
      let text = {
        bare: '[',
        wrap: '{"items":[',
        'wrap-spaced': '{ \n "items" : [ ',
        'fence-bare': '```json\n[',
        'fence-wrap': '```\n{"items": [',
        'crlf-wrap': '{\r\n  "items": [\r\n',
      }[form];
      const ends: number[] = [];
      els.forEach((e, i) => {
        if (i > 0) text += sep();
        text += e.text;
        ends.push(text.length);
      });
      text += form.includes('wrap') ? ' ]\n}' : ']';
      const closed = text.length - (form.includes('wrap') ? 3 : 0);
      if (form.startsWith('fence')) text += '\n```';
      text += one(['', '\nLet me know if you need more.', ' Done.']);
      const all = els.map((e) => JSON.stringify(JSON.parse(e.text)));
      for (let c = 0; c <= text.length; c++) {
        cuts++;
        const got = salvageArray(text.slice(0, c)).map((x) => JSON.stringify(x));
        const expected =
          c >= closed
            ? all
            : els.flatMap((e, i) => (c >= (ends[i] ?? 0) + (e.scalar ? 1 : 0) ? [all[i]] : []));
        if (JSON.stringify(got) !== JSON.stringify(expected) && bad.length < 3) {
          bad.push(`${form} cut=${c} ${JSON.stringify(text.slice(0, c))} => ${got.join(',')}`);
        }
      }
    }
    expect(bad).toEqual([]);
    expect(cuts).toBeGreaterThan(40_000);
  });
});
