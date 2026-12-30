// The step meter of the structured-data readers (src/structured/work.ts).
import { describe, expect, it } from 'vitest';
import { bounded, PageRefusal, spend } from '../../src/structured/work.ts';

describe('the step meter', () => {
  it('lets a scope spend its budget and no more', () => {
    expect(bounded(10, () => [spend(4), spend(6), 'done'].at(-1))).toBe('done');
    expect(() => bounded(10, () => spend(11))).toThrow(PageRefusal);
    expect(() => bounded(10, () => spend(11))).toThrow(/^the page was not read: /);
  });

  it('counts nothing outside a scope, and nothing after one ended early', () => {
    spend(1e12);
    expect(() => bounded(1, () => spend(2))).toThrow(PageRefusal);
    spend(1e12);
    expect(bounded(5, () => spend(5))).toBeUndefined();
  });

  it('charges a scope within another to both, and never grants more than the outer has left', () => {
    bounded(10, () => {
      bounded(100, () => spend(6));
      expect(() => bounded(100, () => spend(5))).toThrow(PageRefusal);
    });
    expect(() =>
      bounded(10, () => {
        bounded(6, () => spend(6));
        spend(5);
      }),
    ).toThrow(PageRefusal);
  });
});
