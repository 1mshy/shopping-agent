import { describe, expect, it } from 'vitest';
import {
  FAST_SEARCH_MAX_SPEND,
  FAST_SEARCH_MAX_TURNS,
  FAST_SEARCH_PER_CALL_MS,
} from '../../../apps/server/src/search/model/index.ts';
import { SEARCH_DEADLINE_MS } from '../../../apps/server/src/search/types.ts';
import { LIMITS } from '../lib/graders.ts';
import {
  enforcesCap,
  heldOutProblem,
  parseOptions,
  plan,
  SpendGuard,
  treeProblem,
  UsageError,
} from '../lib/options.ts';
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

describe('spending the held-out products once', () => {
  const spent = { runs: [{ id: 'h1', at: '2026-12-01T10:00:00.000Z' }] };
  it('refuses a second run id, and lets the first go on', () => {
    expect(heldOutProblem(null, 'h1', false)).toBeNull();
    expect(heldOutProblem(spent, 'h1', false)).toBeNull();
    expect(heldOutProblem(spent, 'h2', false)).toContain('h1');
    expect(heldOutProblem(spent, 'h2', true)).toBeNull();
  });
  it('takes --spend-heldout-again only with the held-out split', () => {
    expect(() => parseOptions([...base, '--spend-heldout-again'])).toThrow(UsageError);
    const args = ['--split', 'heldout', '--spend-heldout', '--spend-heldout-again'];
    expect(parseOptions([...base, ...args]).heldOutAgain).toBe(true);
  });
});

describe('what a run needs before it starts', () => {
  it('is a committed tree, unless told otherwise', () => {
    expect(treeProblem('abc', false)).toBeNull();
    for (const commit of ['abc-dirty', null]) {
      expect(treeProblem(commit, false)).toContain('--allow-dirty');
      expect(treeProblem(commit, true)).toBeNull();
    }
  });
  it('is a price the money cap can be enforced with', () => {
    const card = {
      inputNanosPerMTok: 1,
      outputNanosPerMTok: 1,
      cacheReadNanosPerMTok: null,
      cacheWriteNanosPerMTok: null,
    };
    const prices = { currency: 'USD', standard: card, longPrompt: null } as const;
    const noOutput = { ...card, outputNanosPerMTok: null };
    expect(enforcesCap(prices)).toBe(true);
    expect(enforcesCap(null)).toBe(false);
    expect(enforcesCap({ ...prices, currency: 'EUR' })).toBe(false);
    expect(enforcesCap({ ...prices, standard: noOutput })).toBe(false);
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

describe('the sizes of the label samples', () => {
  it('are a number or all, and left open when not given', () => {
    expect(parseOptions(base).samples).toEqual({});
    const args = ['--identity-sample', 'all', '--price-sample', '189'];
    expect(parseOptions([...base, ...args]).samples).toEqual({ identity: 'all', price: 189 });
    for (const bad of ['0', '1.5', 'most', '']) {
      expect(() => parseOptions([...base, '--price-sample', bad])).toThrow(UsageError);
    }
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
