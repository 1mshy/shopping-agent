// S§5.4 "Clarify in code": one chip when the candidates split on an open attribute and the
// groups' median prices differ by about 15% or more; a cosmetic split is grouped, not asked.
import { describe, expect, it } from 'vitest';
import {
  CLARIFY_SPREAD_BP,
  type ClarifyDecision,
  type ClarifyInput,
  clarifyChip,
  type RankListing,
} from '../../src/index.ts';
import { generator, INTENT, type ListingOverrides, listing, shuffle } from './fixtures.ts';

function withOptions(
  price: number,
  options: Record<string, string>,
  overrides: ListingOverrides = {},
): RankListing {
  return listing(price, { options, ...overrides });
}

function decide(
  listings: readonly RankListing[],
  mustHave: ClarifyInput['intent']['mustHave'] = [],
): ClarifyDecision {
  return clarifyChip({ intent: { currency: INTENT.currency, mustHave }, listings });
}

function storageSplit(cheap: number, dear: number): RankListing[] {
  return [
    withOptions(cheap, { Storage: '256 GB' }),
    withOptions(cheap, { Storage: '256 GB' }),
    withOptions(dear, { Storage: '512 GB' }),
    withOptions(dear, { Storage: '512 GB' }),
  ];
}

describe('clarifyChip', () => {
  it('asks nothing with no candidates', () => {
    expect(decide([])).toEqual({ ask: false, reason: 'no_open_split' });
  });

  it('asks at a 15% spread and not at 14.99%', () => {
    expect(CLARIFY_SPREAD_BP).toBe(1_500);
    const at = decide(storageSplit(10_000, 11_500));
    expect(at.ask).toBe(true);
    if (!at.ask) return;
    expect(at.chip).toMatchObject({
      // Grouped by attributeKey: the matcher's optionKey (storage = capacity) is not exported, and
      // exporting it was outside this unit's files (review round 1, item 3, blocked).
      attribute: 'storage',
      spreadBp: 1_500,
      default: 'show_all_grouped',
    });
    expect(at.chip.options.map((o) => [o.key, o.label, o.median.amountMinor])).toEqual([
      ['256gb', '256 GB', 10_000],
      ['512gb', '512 GB', 11_500],
    ]);
    expect(decide(storageSplit(10_000, 11_499))).toEqual({
      ask: false,
      reason: 'spread_under_threshold',
    });
  });

  it('compares exact medians; the half-up rounding is for display only', () => {
    const r = decide([
      withOptions(10_000, { storage: '256' }),
      withOptions(10_000, { storage: '256' }),
      withOptions(11_499, { storage: '512' }),
      withOptions(11_500, { storage: '512' }),
    ]);
    // Exact medians 10000 and 11499.5: a spread of 14.995%, so nothing is asked, although the
    // dearer median shows as 11500 (exactly 15%).
    expect(r).toEqual({ ask: false, reason: 'spread_under_threshold' });
  });

  it('does not ask about a cosmetic split, however large', () => {
    const r = decide([
      withOptions(10_000, { Colour: 'Black' }),
      withOptions(10_000, { Colour: 'Black' }),
      withOptions(30_000, { Colour: 'Gold' }),
      withOptions(30_000, { Colour: 'Gold' }),
    ]);
    expect(r).toEqual({ ask: false, reason: 'no_open_split' });
  });

  it('does not ask about an attribute the intent already fixes', () => {
    const r = decide(storageSplit(10_000, 20_000), [{ attribute: 'storage', value: '256 GB' }]);
    expect(r).toEqual({ ask: false, reason: 'no_open_split' });
  });

  it('needs two listings in a value before its median counts', () => {
    const r = decide([
      withOptions(10_000, { Storage: '256 GB' }),
      withOptions(10_000, { Storage: '256 GB' }),
      withOptions(20_000, { Storage: '512 GB' }),
    ]);
    expect(r).toEqual({ ask: false, reason: 'no_open_split' });
  });

  it('lists every value seen as an option, even one too thin to count', () => {
    const r = decide([...storageSplit(10_000, 20_000), withOptions(30_000, { Storage: '1 TB' })]);
    expect(r.ask && r.chip.options.map((o) => o.key)).toEqual(['256gb', '512gb', '1tb']);
  });

  it('considers only verified exact or variant offers in the intent currency, new, in stock', () => {
    const dear = { Storage: '512 GB' };
    const ignored = [
      withOptions(20_000, dear, { observation: { currency: 'USD' } }),
      withOptions(20_000, dear, { condition: 'used_good' }),
      withOptions(20_000, dear, { channel: 'marketplace' }),
      withOptions(20_000, dear, { verdict: { relation: 'other_model', decidedBy: 'rules' } }),
      withOptions(20_000, dear, { verdict: { relation: 'unknown', decidedBy: 'rules' } }),
      withOptions(20_000, dear, { verdict: null }),
      withOptions(20_000, dear, { observation: { availability: 'out' } }),
      withOptions(20_000, dear, { observation: null }),
      withOptions(20_000, dear, { trustTier: 'blocked' }),
    ];
    const cheap = [
      withOptions(10_000, { Storage: '256 GB' }),
      withOptions(10_000, { Storage: '256 GB' }),
    ];
    for (let i = 0; i < ignored.length; i++) {
      for (let j = i + 1; j < ignored.length; j++) {
        expect(decide([...cheap, ignored[i] as RankListing, ignored[j] as RankListing])).toEqual({
          ask: false,
          reason: 'no_open_split',
        });
      }
    }
    const variants = [
      withOptions(20_000, dear, { verdict: { relation: 'variant', decidedBy: 'rules' } }),
      withOptions(20_000, dear, { condition: 'unknown' }),
    ];
    expect(decide([...cheap, ...variants]).ask).toBe(true);
  });

  it('groups values and names as a store may write them', () => {
    const r = decide([
      withOptions(10_000, { Storage: '256GB' }),
      withOptions(10_000, { storage: '256 GB' }),
      withOptions(12_000, { STORAGE: '512 gb' }),
      withOptions(12_000, { Storage: '512GB' }),
    ]);
    expect(r.ask && r.chip.options.map((o) => [o.key, o.label])).toEqual([
      ['256gb', '256 GB'],
      ['512gb', '512 gb'],
    ]);
  });

  it('asks about the attribute with the larger spread, then the first by name', () => {
    const r = decide([
      withOptions(10_000, { Storage: '256 GB', RAM: '8 GB' }),
      withOptions(10_000, { Storage: '256 GB', RAM: '16 GB' }),
      withOptions(12_000, { Storage: '512 GB', RAM: '8 GB' }),
      withOptions(12_000, { Storage: '512 GB', RAM: '16 GB' }),
    ]);
    expect(r.ask && r.chip.attribute).toBe('storage');
    const tie = decide([
      withOptions(10_000, { Size: '13 inch', RAM: '8 GB' }),
      withOptions(10_000, { Size: '13 inch', RAM: '8 GB' }),
      withOptions(13_000, { Size: '15 inch', RAM: '16 GB' }),
      withOptions(13_000, { Size: '15 inch', RAM: '16 GB' }),
    ]);
    expect(tie.ask && tie.chip.attribute).toBe('ram');
  });

  it('never asks about what a must-have fixes, under any of the matcher’s names (item 3)', () => {
    const capacity = [
      withOptions(10_000, { Capacity: '256 GB' }),
      withOptions(10_000, { Capacity: '256GB' }),
      withOptions(
        15_000,
        { Capacity: '512 GB' },
        { verdict: { relation: 'variant', decidedBy: 'rules' } },
      ),
      withOptions(
        15_000,
        { Capacity: '512GB' },
        { verdict: { relation: 'variant', decidedBy: 'rules' } },
      ),
    ];
    for (const attribute of ['storage', 'Storage Capacity', 'capacity']) {
      expect(decide(capacity, [{ attribute, value: '256 GB' }])).toEqual({
        ask: false,
        reason: 'no_open_split',
      });
    }
    const colour = [
      withOptions(10_000, { Colour: 'Black', Size: 'S' }),
      withOptions(10_000, { Colour: 'Black', Size: 'S' }),
      withOptions(20_000, { Colour: 'Black', Size: 'L' }),
      withOptions(20_000, { Colour: 'Black', Size: 'L' }),
    ];
    expect(decide(colour).ask).toBe(true);
    expect(decide(colour, [{ attribute: 'size', value: 'M' }]).ask).toBe(false);
  });

  it('leaves out a listing that breaks a must-have of the intent (item 3)', () => {
    const r = decide(
      [
        withOptions(10_000, { RAM: '16 GB', Storage: '256 GB' }),
        withOptions(10_000, { RAM: '16 GB', Storage: '256 GB' }),
        withOptions(
          20_000,
          { RAM: '8 GB', Storage: '512 GB' },
          {
            verdict: { relation: 'variant', decidedBy: 'rules' },
          },
        ),
        withOptions(
          20_000,
          { RAM: '8 GB', Storage: '512 GB' },
          {
            verdict: { relation: 'variant', decidedBy: 'rules' },
          },
        ),
      ],
      [{ attribute: 'ram', value: '16 GB' }],
    );
    expect(r).toEqual({ ask: false, reason: 'no_open_split' });
  });

  it('treats colour names in their many forms as cosmetic (item 10)', () => {
    for (const name of [
      'Colour Name',
      'Color Family',
      'Case Color',
      'Colorway',
      'Kolor',
      'Cor',
      'Färg',
      'Farbe',
      'Couleur',
      'Finish',
      'Pattern',
    ]) {
      const mk = (p: number, v: string) => withOptions(p, { [name]: v });
      const d = decide([
        mk(10_000, 'Black'),
        mk(10_000, 'Black'),
        mk(15_000, 'Gold'),
        mk(15_000, 'Gold'),
      ]);
      expect([name, d]).toEqual([name, { ask: false, reason: 'no_open_split' }]);
    }
  });

  it('asks when the cheaper median is zero and the dearer is not', () => {
    const r = decide(storageSplit(0, 100));
    expect(r.ask && r.chip.spreadBp).toBeNull();
    expect(decide(storageSplit(0, 0))).toEqual({ ask: false, reason: 'spread_under_threshold' });
  });

  it('gives the same answer for any order of the listings', () => {
    const listings = [
      ...storageSplit(10_000, 13_000),
      withOptions(11_000, { Storage: '256 GB', Colour: 'Red' }),
      withOptions(9_000, { Storage: '1 TB' }),
      withOptions(9_500, { Storage: '1TB' }),
    ];
    const expected = decide(listings);
    const rand = generator(42);
    for (let k = 0; k < 50; k++) expect(decide(shuffle(rand, listings))).toEqual(expected);
    expect(expected.ask && expected.chip.options[0]?.listingIds).toEqual(
      [listings[5]?.listingId, listings[6]?.listingId].sort((a, b) => (a ?? 0) - (b ?? 0)),
    );
  });
});
