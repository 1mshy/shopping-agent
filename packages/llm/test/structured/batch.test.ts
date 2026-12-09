// Batches (S§5.7 "bare `[]` and truncated batches are detected"): the per-id check of an answer,
// and the salvage of the complete items of an array cut off mid-way. The salvage reads exactly what
// a full parse of the same reply on the same rung would have read, up to the cut.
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
  it('keeps the items before a cut inside a string', () => {
    expect(salvageArray('[{"id":"a","v":1},{"id":"b","note":"hel', null)).toEqual([
      { id: 'a', v: 1 },
    ]);
  });

  it('keeps the items before a cut inside a nested object', () => {
    expect(salvageArray('[{"id":"a","x":{"y":1}},{"id":"b","x":{"y":', null)).toEqual([
      { id: 'a', x: { y: 1 } },
    ]);
  });

  it('keeps every item when the cut falls between items', () => {
    expect(salvageArray('[{"id":"a"},{"id":"b"},', null)).toEqual([{ id: 'a' }, { id: 'b' }]);
    expect(salvageArray('[{"id":"a"},{"id":"b"}', null)).toEqual([{ id: 'a' }, { id: 'b' }]);
    expect(salvageArray('[{"id":"a"},\n  ', null)).toEqual([{ id: 'a' }]);
  });

  it('keeps nothing when the cut falls right after [', () => {
    expect(salvageArray('[', null)).toEqual([]);
    expect(salvageArray('[\n  ', 'items')).toEqual([]);
  });

  it('is not fooled by brackets, braces and escaped quotes in strings', () => {
    expect(salvageArray(String.raw`[{"id":"a","t":"]}\"[{"},{"id":"b","t":"\"]`, null)).toEqual([
      { id: 'a', t: ']}"[{' },
    ]);
  });

  it('reads the `items` property of a wrapper on a wrapper rung, and nothing else', () => {
    expect(salvageArray('{"items":[{"id":"a"},{"id":"b"', 'items')).toEqual([{ id: 'a' }]);
    expect(salvageArray('{"verdicts": [{"id":"a"}, {"id":', 'items')).toEqual([]);
    const decoy = '{"notes":[{"id":"a","match":true}],"items":[{"id":"a","match":false},{"id":"b"';
    expect(salvageArray(decoy, 'items')).toEqual([{ id: 'a', match: false }]);
    expect(salvageArray('{"notes":[{"id":"a"}],"ite', 'items')).toEqual([]);
  });

  it('salvages no wrapper cut open on the text rung, where more keys could follow', () => {
    expect(salvageArray('{"verdicts": [{"id":"a"}, {"id":', null)).toEqual([]);
    expect(salvageArray('{"verdicts": [{"id":"a"}]}', null)).toEqual([{ id: 'a' }]);
    expect(salvageArray('{"verdicts": [{"id":"a"}], "n": 1}', null)).toEqual([]);
  });

  it('reads the array after prose and an opening fence', () => {
    expect(salvageArray('Here they are:\n```json\n[{"id":"a"},{"id":', null)).toEqual([
      { id: 'a' },
    ]);
    expect(salvageArray('See [the list]: [{"id":"a"},{"id":', null)).toEqual([{ id: 'a' }]);
  });

  it('salvages nothing when a complete value came before the cut one', () => {
    expect(salvageArray('Example: [{"id":"z"}]\nAnswer: [{"id":"a"},{"id":', null)).toEqual([]);
  });

  it('keeps a scalar item only once a delimiter follows it', () => {
    expect(salvageArray('[1, 2, 3', null)).toEqual([1, 2]);
    expect(salvageArray('[1, 2, -', null)).toEqual([1, 2]);
    expect(salvageArray('[1, 2, 3\n', null)).toEqual([1, 2, 3]);
    expect(salvageArray('["a", "b", "c"', null)).toEqual(['a', 'b', 'c']);
    expect(salvageArray('[true, nul', null)).toEqual([true]);
    expect(salvageArray('[{"id":"a","score":1', null)).toEqual([]);
  });

  it('stops before an item holding an integer it cannot read exactly', () => {
    expect(salvageArray('[{"id":"a"},{"id":"b","n":12345678901234567890},{"id":"c"', null)).toEqual(
      [{ id: 'a' }],
    );
  });

  it('reads a complete array whole', () => {
    expect(salvageArray('[{"id":"a"},{"id":"b"}]', null)).toEqual([{ id: 'a' }, { id: 'b' }]);
    expect(salvageArray('{"items":[{"id":"a"}],"notes":[1]}', 'items')).toEqual([{ id: 'a' }]);
  });

  it('finds nothing where there is no array', () => {
    expect(salvageArray('I cannot help with that.', null)).toEqual([]);
    expect(salvageArray('{"id":"a"}', 'items')).toEqual([]);
    expect(salvageArray('', null)).toEqual([]);
  });

  it('stops at the depth bound', () => {
    const deep = `[{"id":"a"},${'['.repeat(200)}`;
    expect(salvageArray(deep, null)).toEqual([{ id: 'a' }]);
  });
});

// ---- Property: a salvage is a prefix of what the full parse reads ----

let seed = 12345;
const rnd = () => {
  seed = (seed * 1103515245 + 12345) & 0x7fffffff;
  return seed / 0x7fffffff;
};
const pick = <T>(a: readonly T[]): T => a[Math.floor(rnd() * a.length)] as T;
const STR = ['a', 'é', '😀', '\\', '"', '\n', '\u0001', '{', ']', ',', ' ', 'x', 'items'];
function genValue(depth: number): unknown {
  switch (Math.floor(rnd() * (depth > 3 ? 5 : 7))) {
    case 0:
      return Math.floor(rnd() * 2000) - 1000;
    case 1:
      return rnd() * 100;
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

/** The items a full parse of the text reads on a rung, written out from the ladder's rules. */
function fullItems(text: string, wrapKey: 'items' | null): unknown[] {
  const read = extractJson(text);
  if (!read.ok) return [];
  let value = read.value;
  if (wrapKey !== null) {
    if (isRecord(value) && Object.hasOwn(value, wrapKey)) value = value[wrapKey];
  } else if (isRecord(value)) {
    const keys = Object.keys(value);
    if (keys.length === 1 && Array.isArray(value[keys[0] ?? ''])) value = value[keys[0] ?? ''];
  }
  return Array.isArray(value) ? value : [];
}

describe('salvageArray, property', () => {
  it('every cut of every form gives a prefix of the full parse, and the whole at the end', () => {
    let checked = 0;
    const bad: string[] = [];
    for (let t = 0; t < 150; t++) {
      const arr = Array.from({ length: 1 + Math.floor(rnd() * 5) }, () => genValue(0));
      const decoy = Array.from({ length: 1 + Math.floor(rnd() * 3) }, () => genValue(1));
      const j = (x: unknown, indent?: number) => JSON.stringify(x, null, indent);
      const forms: [string, 'items' | null][] = [
        [j(arr), null],
        [j(arr, 2), null],
        [`Here you go:\n\`\`\`json\n${j(arr)}\n\`\`\``, null],
        [`Answer: ${j(arr)}\nThat is all.`, null],
        [j({ verdicts: arr }), null],
        [j(arr), 'items'],
        [j({ items: arr }), 'items'],
        [j({ notes: decoy, items: arr }), 'items'],
        [j({ items: arr, notes: decoy }, 1), 'items'],
        [j({ n: 1, s: 'x]', items: arr, after: decoy }), 'items'],
      ];
      for (const [full, wrapKey] of forms) {
        const whole = fullItems(full, wrapKey).map((x) => JSON.stringify(x));
        for (let cut = 0; cut <= full.length; cut++) {
          const got = salvageArray(full.slice(0, cut), wrapKey).map((x) => JSON.stringify(x));
          checked++;
          const prefix = got.length <= whole.length && got.every((g, i) => g === whole[i]);
          const atEnd = cut < full.length || got.length === whole.length;
          if ((!prefix || !atEnd) && bad.length < 3) {
            bad.push(`${wrapKey} ${full.slice(0, cut)} => ${got.join(',')} | ${whole.join(',')}`);
          }
        }
      }
    }
    expect(bad).toEqual([]);
    expect(checked).toBeGreaterThan(50_000);
  });
});
