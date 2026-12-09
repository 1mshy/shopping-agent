// Batches (S§5.7 "bare `[]` and truncated batches are detected"): the per-id check of an answer,
// and the salvage of the complete items of an array cut off mid-way.
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { checkBatch, salvageArray } from '../../src/index.ts';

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

  it('drops and reports an unknown id, bounded', () => {
    const long = `zz${'z'.repeat(500)}`;
    const check = checkBatch(spec, [v('a'), v('b'), v('c'), v(long)]);
    expect(check.missing).toEqual([]);
    expect(check.items.has(long)).toBe(false);
    expect(check.issues).toHaveLength(1);
    expect(check.issues[0]?.kind).toBe('unknown_id');
    expect(check.issues[0]?.index).toBe(3);
    expect(check.issues[0]?.id?.length).toBeLessThanOrEqual(64);
  });

  it('keeps one copy of an id given twice alike, and reports it', () => {
    const check = checkBatch(spec, [v('a'), v('b'), v('a'), v('c')]);
    expect(check.items.get('a')).toEqual(v('a'));
    expect(check.missing).toEqual([]);
    expect(check.issues).toEqual([expect.objectContaining({ kind: 'duplicate_id', id: 'a' })]);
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

  it('refuses ids asked twice: a caller bug', () => {
    expect(() => checkBatch({ ...spec, ids: ['a', 'a'] }, [])).toThrow(/twice/);
  });
});

describe('salvageArray', () => {
  it('keeps the items before a cut inside a string', () => {
    expect(salvageArray('[{"id":"a","v":1},{"id":"b","note":"hel')).toEqual([{ id: 'a', v: 1 }]);
  });

  it('keeps the items before a cut inside a nested object', () => {
    expect(salvageArray('[{"id":"a","x":{"y":1}},{"id":"b","x":{"y":')).toEqual([
      { id: 'a', x: { y: 1 } },
    ]);
  });

  it('keeps every item when the cut falls between items', () => {
    expect(salvageArray('[{"id":"a"},{"id":"b"},')).toEqual([{ id: 'a' }, { id: 'b' }]);
    expect(salvageArray('[{"id":"a"},{"id":"b"}')).toEqual([{ id: 'a' }, { id: 'b' }]);
    expect(salvageArray('[{"id":"a"},\n  ')).toEqual([{ id: 'a' }]);
  });

  it('keeps nothing when the cut falls right after [', () => {
    expect(salvageArray('[')).toEqual([]);
    expect(salvageArray('[\n  ')).toEqual([]);
  });

  it('is not fooled by brackets, braces and escaped quotes in strings', () => {
    expect(salvageArray(String.raw`[{"id":"a","t":"]}\"[{"},{"id":"b","t":"\"]`)).toEqual([
      { id: 'a', t: ']}"[{' },
    ]);
  });

  it('reads the array inside a wrapper object', () => {
    expect(salvageArray('{"items":[{"id":"a"},{"id":"b"')).toEqual([{ id: 'a' }]);
    expect(salvageArray('{"verdicts": [{"id":"a"}, {"id":')).toEqual([{ id: 'a' }]);
  });

  it('reads the array after prose and an opening fence', () => {
    expect(salvageArray('Here they are:\n```json\n[{"id":"a"},{"id":')).toEqual([{ id: 'a' }]);
  });

  it('keeps a scalar item only once a delimiter follows it', () => {
    expect(salvageArray('[1, 2, 3')).toEqual([1, 2]);
    expect(salvageArray('["a", "b", "c"')).toEqual(['a', 'b', 'c']);
    expect(salvageArray('[true, nul')).toEqual([true]);
  });

  it('reads a complete array whole', () => {
    expect(salvageArray('[{"id":"a"},{"id":"b"}]')).toEqual([{ id: 'a' }, { id: 'b' }]);
  });

  it('finds nothing where there is no array', () => {
    expect(salvageArray('I cannot help with that.')).toEqual([]);
    expect(salvageArray('{"id":"a"}')).toEqual([]);
    expect(salvageArray('')).toEqual([]);
  });

  it('stops at the depth bound', () => {
    const deep = `[{"id":"a"},${'['.repeat(200)}`;
    expect(salvageArray(deep)).toEqual([{ id: 'a' }]);
  });
});
