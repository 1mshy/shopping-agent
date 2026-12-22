import { searchInputPath } from '@agentic-dasher/core';
import { describe, expect, it } from 'vitest';
import type { GoldProduct, SplitManifest } from '../../gold/lib/formats.ts';
import { buildSearchSet, derivedSearchSet, loadSearchSet, queryText } from '../lib/set.ts';

const identity = (over: Partial<GoldProduct['identity']>): GoldProduct['identity'] => ({
  brand: 'Example',
  model: 'EX-100',
  mustHave: {},
  condition: 'new',
  packQuantity: 1,
  ...over,
});
const product = (id: string, country: string, over = {}): GoldProduct => ({
  id,
  category: 'example',
  country,
  identity: identity(over),
});
const split = (sides: Record<string, 'dev' | 'held_out'>): SplitManifest => ({
  formatVersion: 1,
  seed: 's',
  toolVersion: 't',
  assignments: Object.entries(sides).map(([productId, side]) => ({ productId, side, run: 1 })),
});

describe('the query rule', () => {
  it('types brand, model and measures, and nothing else', () => {
    const mustHave = { colour: '18K gold', capacity: '2 TB', heatsink: 'without heatsink' };
    expect(queryText(identity({ mustHave, mpn: 'X-1' }))).toBe('Example EX-100 2 TB');
  });
  it('does not repeat the brand or a measure the model states', () => {
    const model = 'Example Pot (6-Quart)';
    expect(queryText(identity({ model, mustHave: { capacity: '6 quart (5.7 L)' } }))).toBe(
      'Example Pot 6-Quart',
    );
  });
});

describe('search-v1', () => {
  const set = loadSearchSet();
  it('is what the rule derives from matcher-v1 today', () => {
    expect(set).toEqual(derivedSearchSet());
  });
  it('asks each product once in each of three markets, on one side of the split', () => {
    const count = (side: string) => set.queries.filter((q) => q.split === side).length;
    expect([set.queries.length, count('dev'), count('held_out')]).toEqual([174, 117, 57]);
    expect(new Set(set.queries.map((q) => q.id)).size).toBe(174);
    const asked = set.queries.map((q) => `${q.market.country} ${q.query.toLowerCase()}`);
    expect(new Set(asked).size).toBe(174);
  });
  it('types only text the search takes as a product name', () => {
    for (const q of set.queries) {
      const decision = searchInputPath(q.query);
      expect([q.id, decision.ok && decision.path]).toEqual([q.id, 'interpret']);
    }
  });
});

describe('twins', () => {
  const twins = [product('p-ca', 'CA', { mpn: 'A' }), product('p-us', 'US', { mpn: 'B' })];
  it('are one product, each market with the identity captured there', () => {
    const { queries } = buildSearchSet(twins, split({ 'p-ca': 'dev', 'p-us': 'dev' }), 'x');
    expect(queries.map((q) => [q.id, q.identityFrom, q.home])).toEqual([
      ['p-ca.ca', 'p-ca', true],
      ['p-ca.us', 'p-us', true],
      ['p-ca.de', 'p-ca', false],
    ]);
  });
  it('are refused across the split', () => {
    const across = split({ 'p-ca': 'dev', 'p-us': 'held_out' });
    expect(() => buildSearchSet(twins, across, 'x')).toThrow('both sides');
  });
});
