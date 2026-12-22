import { describe, expect, it } from 'vitest';
import {
  FAST_SEARCH_MAX_SPEND,
  FAST_SEARCH_MAX_TURNS,
  FAST_SEARCH_PER_CALL_MS,
} from '../../../apps/server/src/search/model/index.ts';
import { SEARCH_DEADLINE_MS } from '../../../apps/server/src/search/types.ts';
import { LIMITS } from '../lib/graders.ts';
import { parseOptions, plan, SpendGuard, UsageError } from '../lib/options.ts';
import { loadSearchSet } from '../lib/set.ts';

const set = loadSearchSet();
const base = ['--run', 'r1', '--model', 'claude-haiku-5-5'];
const heldOut = new Set(set.queries.filter((q) => q.split === 'held_out').map((q) => q.productId));

describe('limits', () => {
  it("are the server's own", () => {
    expect(LIMITS).toMatchObject({
      searchMs: SEARCH_DEADLINE_MS,
      callMs: FAST_SEARCH_PER_CALL_MS,
      modelCalls: FAST_SEARCH_MAX_TURNS,
      spendNanos: FAST_SEARCH_MAX_SPEND.amountNanos,
    });
  });
});

describe('the held-out lock', () => {
  it('refuses the held-out split without the second flag, a dry run included', () => {
    expect(() => parseOptions([...base, '--split', 'heldout'])).toThrow('--spend-heldout');
    expect(() => parseOptions([...base, '--split', 'heldout', '--dry-run'])).toThrow(UsageError);
    expect(parseOptions([...base, '--split', 'heldout', '--spend-heldout']).split).toBe('held_out');
  });
  it('never plans a held-out product on dev, by default or by name', () => {
    const planned = plan(set, parseOptions(base));
    expect(planned).toHaveLength(117 * 3);
    expect(planned.filter((p) => heldOut.has(p.query.productId))).toEqual([]);
    for (const id of heldOut) {
      const named = parseOptions([...base, '--products', `a1-mini,${id}`]);
      expect(() => plan(set, named)).toThrow(`${id} is not a product of the dev split`);
    }
  });
});

describe('the selection', () => {
  it('runs the trials of a pair one after the other', () => {
    const args = ['--products', 'a1-mini', '--markets', 'DE,CA', '--trials', '2'];
    expect(plan(set, parseOptions([...base, ...args])).map((p) => p.key)).toEqual([
      'a1-mini.ca#1',
      'a1-mini.ca#2',
      'a1-mini.de#1',
      'a1-mini.de#2',
    ]);
  });
  it('refuses what it does not know', () => {
    for (const args of [
      ['--markets', 'FR'],
      ['--trials', '0'],
      ['--cap-usd', 'lots'],
      ['--split', 'all'],
      ['--rules-only'],
      ['--concurrency', '4'],
    ]) {
      expect(() => parseOptions([...base, ...args])).toThrow(UsageError);
    }
    expect(() => parseOptions(['--run', 'r1'])).toThrow('--model');
  });
});

describe('the spend guard', () => {
  it('starts nothing whose worst case would pass the cap', () => {
    const guard = new SpendGuard(100);
    expect([guard.fits(100), guard.fits(101)]).toEqual([true, false]);
    guard.book(40, 60);
    expect([guard.fits(60), guard.fits(61)]).toEqual([true, false]);
  });
  it('books an unknown cost at its worst case, never at zero', () => {
    const guard = new SpendGuard(100);
    guard.book(null, 60);
    expect([guard.spentNanos, guard.fits(41)]).toEqual([60, false]);
  });
});
