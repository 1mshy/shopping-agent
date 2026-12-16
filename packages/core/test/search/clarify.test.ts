// S§5.4 "Clarify in code": one chip when the candidates split on an open attribute and the
// groups' median prices differ by about 15% or more; a cosmetic split is grouped, not asked.
import { describe, expect, it } from 'vitest';
import {
  CLARIFY_SPREAD_BP,
  type ClarifyDecision,
  type ClarifyInput,
  clarifyChip,
  type RankIntent,
  type RankListing,
  rankResult,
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
  const ranked = rankResult({ intent: { ...INTENT, mustHave }, listings });
  if (!ranked.ok) throw new Error(ranked.refusal.code);
  return clarifyChip({
    intent: { currency: INTENT.currency, mustHave },
    listings,
    result: ranked.value,
  });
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
    const r = decide([...storageSplit(10_000, 12_000), withOptions(13_000, { Storage: '1 TB' })]);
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
      withOptions(15_000, { Colour: 'Black', Size: 'L' }),
      withOptions(15_000, { Colour: 'Black', Size: 'L' }),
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

  it('asks nothing when the cheaper median is zero and the dearer is not', () => {
    // Variants: the outlier rule judges exact listings only, so a zero price stays a candidate.
    // PR 73, round 5: 100 is more than 4 times 0, so the 4-times bound asks nothing (was: asked,
    // with spreadBp null).
    const variant = { verdict: { relation: 'variant', decidedBy: 'rules' } } as const;
    const split = (cheap: number, dear: number) =>
      storageSplit(cheap, dear).map((l) => ({ ...l, ...variant }));
    expect(decide(split(0, 100))).toEqual({ ask: false, reason: 'step_too_large' });
    expect(decide(split(0, 0))).toEqual({ ask: false, reason: 'spread_under_threshold' });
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

  it('asks about neither of two names that share a value (review round 2, item 6)', () => {
    const r = decide([
      withOptions(1_000, { Storage: '128 GB' }),
      withOptions(1_000, { Storage: '128 GB' }),
      withOptions(1_300, { Storage: '256 GB' }),
      withOptions(1_300, { Storage: '256 GB' }),
      withOptions(1_000, { Capacity: '128 GB' }),
      withOptions(1_300, { Capacity: '256GB' }),
    ]);
    expect(r).toEqual({ ask: false, reason: 'attribute_names_differ' });
    // Another attribute can still be asked.
    const sized = decide([
      withOptions(1_000, { Storage: '128 GB', Size: 'S' }),
      withOptions(1_000, { Storage: '128 GB', Size: 'S' }),
      withOptions(1_300, { Capacity: '128 GB', Size: 'L' }),
      withOptions(1_300, { Capacity: '128 GB', Size: 'L' }),
    ]);
    expect(sized.ask && sized.chip.attribute).toBe('size');
  });

  it('treats an attribute holding a must-have value as fixed, whatever its name', () => {
    const r = decide(
      [
        withOptions(1_000, { Capacity: '256 GB' }),
        withOptions(1_000, { Capacity: '256 GB' }),
        withOptions(1_300, { Capacity: '256 GB (2 x 128 GB)' }),
        withOptions(1_300, { Capacity: '256 GB (2 x 128 GB)' }),
      ],
      [{ attribute: 'storage', value: '256 GB' }],
    );
    expect(r).toEqual({ ask: false, reason: 'no_open_split' });
  });

  it('leaves out a listing the outlier rule sets apart (item 7)', () => {
    const r = decide([
      withOptions(1_000, { Size: 'S' }),
      withOptions(1_000, { Size: 'S' }),
      withOptions(1_000, { Size: 'L' }),
      withOptions(1, { Size: 'L' }),
      withOptions(1, { Size: 'L' }),
    ]);
    expect(r).toEqual({ ask: false, reason: 'no_open_split' });
  });

  it('asks about a price step of two tiers judged exact, four stores (review round 3, C)', () => {
    const cheap = [
      withOptions(100_00, { Storage: '128 GB' }),
      withOptions(100_00, { Storage: '128 GB' }),
    ];
    const dear = [
      withOptions(200_00, { Storage: '512 GB' }),
      withOptions(200_00, { Storage: '512 GB' }),
    ];
    const listings = [...cheap, ...dear];
    const ranked = rankResult({ intent: INTENT, listings });
    if (!ranked.ok) throw new Error(ranked.refusal.code);
    // PR 73, round 4: nothing is set apart (two stores above 100's bound, one agreeing), so the
    // chip asks by its ordinary rule; was: both 100s apart, headline 200.
    expect(ranked.value.apart).toEqual([]);
    expect(ranked.value.headline?.price.amountMinor).toBe(100_00);
    const d = decide(listings);
    expect(d.ask).toBe(true);
    if (!d.ask) return;
    expect(d.chip.attribute).toBe('storage');
    expect(d.chip.options.map((o) => [o.key, o.median.amountMinor, o.listingIds])).toEqual([
      ['128gb', 100_00, cheap.map((l) => l.listingId)],
      ['512gb', 200_00, dear.map((l) => l.listingId)],
    ]);
    expect(d.chip.spreadBp).toBe(10_000);
  });

  it('asks about an asymmetric step: two at 100 with 128 GB, four at 200 with 512 GB (C)', () => {
    const d = decide([
      withOptions(100_00, { Storage: '128 GB' }),
      withOptions(100_00, { Storage: '128 GB' }),
      ...[1, 2, 3, 4].map(() => withOptions(200_00, { Storage: '512 GB' })),
    ]);
    expect(d.ask && d.chip.options.map((o) => o.key)).toEqual(['128gb', '512gb']);
  });

  it('does not let one misread manufacture a question: B {100, 10} beside A {100, 100} (C)', () => {
    const d = decide([
      withOptions(100, { Size: 'A' }),
      withOptions(100, { Size: 'A' }),
      withOptions(100, { Size: 'B' }),
      withOptions(10, { Size: 'B' }),
    ]);
    expect(d).toEqual({ ask: false, reason: 'no_open_split' });
  });

  it('does not take back a value of a single offer set apart (C)', () => {
    const d = decide([
      withOptions(100, { Size: 'A' }),
      withOptions(100, { Size: 'A' }),
      withOptions(100, { Size: 'A' }),
      withOptions(10, { Size: 'B' }),
    ]);
    expect(d).toEqual({ ask: false, reason: 'no_open_split' });
    // Nor offer it as an option when another split asks.
    const asked = decide([
      ...[1, 2, 3].map(() => withOptions(100, { Size: 'A' })),
      ...[1, 2, 3].map(() => withOptions(200, { Size: 'B' })),
      withOptions(10, { Size: 'C' }),
    ]);
    expect(asked.ask && asked.chip.options.map((o) => o.key)).toEqual(['a', 'b']);
  });

  it('admits offers of unknown stock as candidates, which may headline (review round 3, F)', () => {
    const variant = { verdict: { relation: 'variant', decidedBy: 'rules' } } as const;
    const d = decide([
      withOptions(100, { Storage: '128 GB' }, variant),
      withOptions(100, { Storage: '128 GB' }, variant),
      withOptions(
        200,
        { Storage: '256 GB' },
        { ...variant, observation: { availability: 'unknown' } },
      ),
      withOptions(
        200,
        { Storage: '256 GB' },
        { ...variant, observation: { availability: 'unknown' } },
      ),
    ]);
    expect(d.ask).toBe(true);
  });

  it('never throws on a listing left out of the ranked result or set apart as invalid (G)', () => {
    const good = [
      withOptions(100, { Storage: '128 GB' }),
      withOptions(100, { Storage: '128 GB' }),
      withOptions(130, { Storage: '256 GB' }),
      withOptions(130, { Storage: '256 GB' }),
    ];
    const odd = [
      null,
      { ...withOptions(1, { Storage: '1 TB' }), listingId: 0 },
      { ...withOptions(1, { Storage: '1 TB' }), verdict: undefined },
      { ...withOptions(1, { Storage: '1 TB' }), observation: undefined },
      { ...withOptions(1, {}), options: 'Storage' },
    ] as unknown as RankListing[];
    const listings = [...odd, ...good];
    const ranked = rankResult({ intent: INTENT, listings });
    if (!ranked.ok) throw new Error(ranked.refusal.code);
    const d = clarifyChip({ intent: INTENT, listings, result: ranked.value });
    expect(d.ask && d.chip.options.map((o) => o.key)).toEqual(['128gb', '256gb']);
  });

  it('treats shade words as cosmetic, unless the name also names a size (item 8)', () => {
    const split = (name: string) =>
      decide([
        withOptions(1_000, { [name]: 'A1' }),
        withOptions(1_000, { [name]: 'A1' }),
        withOptions(1_300, { [name]: 'B2' }),
        withOptions(1_300, { [name]: 'B2' }),
      ]);
    for (const name of [
      'Farbton',
      'Shade',
      'Shades',
      'Hue',
      'Hues',
      'Tint',
      'Tints',
      'Tone',
      'Tones',
    ]) {
      expect([name, split(name).ask]).toEqual([name, false]);
    }
    for (const name of [
      'Colour/Size',
      'Color Size',
      'Colour and Storage',
      'Colour Capacity',
      'Color Memory',
      'Colour Length',
      'Color Width',
      'Colour Pack',
      'Color Quantity',
      'Decor',
      'Encoder',
      'Corsair Model',
    ]) {
      expect([name, split(name).ask]).toEqual([name, true]);
    }
  });
});

describe('review rounds 4 and 5: the chip beside the store-based outlier rule', () => {
  const at = (price: number, storeId: number, storage: string, overrides: ListingOverrides = {}) =>
    withOptions(price, { Storage: storage }, { storeId, ...overrides });
  function both(listings: readonly RankListing[]) {
    const ranked = rankResult({ intent: INTENT, listings });
    if (!ranked.ok) throw new Error(ranked.refusal.code);
    const chip = clarifyChip({ intent: INTENT, listings, result: ranked.value });
    const apart = ranked.value.apart
      .filter((r) => r.apart === 'outlier')
      .map((r) => r.listingId)
      .sort((a, b) => a - b);
    return { result: ranked.value, chip, apart };
  }
  const keys = (d: ClarifyDecision) => (d.ask ? d.chip.options.map((o) => o.key) : d.reason);

  it('256 GB at 10000@A, 10000@B; 512 GB at 20000@C, 20000@D: nothing apart, headline 10000, asks (M1)', () => {
    const { result, chip, apart } = both([
      at(10_000, 1, '256 GB'),
      at(10_000, 2, '256 GB'),
      at(20_000, 3, '512 GB'),
      at(20_000, 4, '512 GB'),
    ]);
    expect(apart).toEqual([]);
    expect(result.headline?.price.amountMinor).toBe(10_000);
    expect(keys(chip)).toEqual(['256gb', '512gb']);
  });

  it('256 GB at 9000@A, 10000@B, 12500@C; 512 GB at 20000 at three more stores: headline 9000, asks (M2)', () => {
    const { result, chip, apart } = both([
      at(9_000, 1, '256 GB'),
      at(10_000, 2, '256 GB'),
      at(12_500, 3, '256 GB'),
      at(20_000, 4, '512 GB'),
      at(20_000, 5, '512 GB'),
      at(20_000, 6, '512 GB'),
    ]);
    expect(apart).toEqual([]);
    expect(result.headline?.price.amountMinor).toBe(9_000);
    expect(keys(chip)).toEqual(['256gb', '512gb']);
  });

  it('7: 256 GB at 10000@A, 10000@B; 512 GB at 20000 at three more stores: nothing apart, headline 10000, asks (round 5; was: both apart)', () => {
    // Round 4 set the 10000s apart (3 above > 1 agreeing + 1) and asked through the step. Round 5:
    // 20000 is not beyond 4 times 10000, so a price another store backs is kept.
    const cheap = [at(10_000, 1, '256 GB'), at(10_000, 2, '256 GB')];
    const { result, chip, apart } = both([
      ...cheap,
      at(20_000, 3, '512 GB'),
      at(20_000, 4, '512 GB'),
      at(20_000, 5, '512 GB'),
    ]);
    expect(apart).toEqual([]);
    expect(
      result.groups.exact.find((r) => r.listingId === cheap[0]?.listingId)?.outlier,
    ).toMatchObject({
      agree: 1,
      above: 3,
      far: false,
    });
    expect(result.headline?.price.amountMinor).toBe(10_000);
    expect(keys(chip)).toEqual(['256gb', '512gb']);
  });

  it('128/256/512 GB at 100 ×2 / 200 ×3 / 800 ×3 stores: nothing apart, and no question beyond 4 times (round 5; was: the 128s apart, asked)', () => {
    const { chip, apart } = both([
      at(100, 1, '128 GB'),
      at(100, 2, '128 GB'),
      at(200, 3, '256 GB'),
      at(200, 4, '256 GB'),
      at(200, 5, '256 GB'),
      at(800, 6, '512 GB'),
      at(800, 7, '512 GB'),
      at(800, 8, '512 GB'),
    ]);
    expect(apart).toEqual([]);
    // The values the question would name span 100 to 800: more than 4 times.
    expect(chip).toEqual({ ask: false, reason: 'step_too_large' });
  });

  it('a step of exactly 4 times keeps both tiers and asks; just over it sets the cheap tier apart (round 5)', () => {
    for (const [dear, apartCount, want] of [
      [400, 0, ['128gb', '512gb']],
      [401, 2, 'no_open_split'],
    ] as const) {
      const { chip, apart } = both([
        at(100, 1, '128 GB'),
        at(100, 2, '128 GB'),
        at(dear, 3, '512 GB'),
        at(dear, 4, '512 GB'),
        at(dear, 5, '512 GB'),
      ]);
      expect([dear, apart.length, keys(chip)]).toEqual([dear, apartCount, want]);
    }
  });

  it('asks about variants up to 4 times and not beyond, whatever their relation (round 5)', () => {
    const variant = { verdict: { relation: 'variant', decidedBy: 'rules' } } as const;
    for (const [dear, want] of [
      [400, ['128gb', '512gb']],
      [401, 'step_too_large'],
    ] as const) {
      const { chip, apart } = both([
        at(100, 1, '128 GB', variant),
        at(100, 2, '128 GB', variant),
        at(dear, 3, '512 GB', variant),
        at(dear, 4, '512 GB', variant),
      ]);
      expect([dear, apart.length, keys(chip)]).toEqual([dear, 0, want]);
    }
  });

  it('16: 128 GB at 100@A, 120@B beside 256 GB at 10000@C, 10100@D, all exact: the cheap ones apart, no question', () => {
    const cheap = [at(100, 1, '128 GB'), at(120, 2, '128 GB')];
    const { chip, apart } = both([...cheap, at(10_000, 3, '256 GB'), at(10_100, 4, '256 GB')]);
    expect(apart).toEqual(cheap.map((l) => l.listingId));
    expect(chip).toEqual({ ask: false, reason: 'no_open_split' });
  });

  it('counts every value the question would name in the 4-times bound, a thin one too', () => {
    const variant = { verdict: { relation: 'variant', decidedBy: 'rules' } } as const;
    const ls = (thin: number) => [
      at(100, 1, '128 GB', variant),
      at(100, 2, '128 GB', variant),
      at(130, 3, '256 GB', variant),
      at(130, 4, '256 GB', variant),
      at(thin, 5, '512 GB', variant),
    ];
    // The chip offers every value seen, so a single 512 GB offer at 1000 is named: 10 times.
    expect(both(ls(400)).chip.ask).toBe(true);
    expect(both(ls(1_000)).chip).toEqual({ ask: false, reason: 'step_too_large' });
  });

  it('16: the same cheap listings judged variant: no question (the 4-times bound, C1)', () => {
    const variant = { verdict: { relation: 'variant', decidedBy: 'rules' } } as const;
    const { chip, apart } = both([
      at(100, 1, '128 GB', variant),
      at(120, 2, '128 GB', variant),
      at(10_000, 3, '256 GB'),
      at(10_100, 4, '256 GB'),
    ]);
    expect(apart).toEqual([]);
    expect(chip).toEqual({ ask: false, reason: 'step_too_large' });
  });

  it('16: 128 GB at 100 at two stores and 256 GB at 200 at three: nothing apart, asks', () => {
    const { chip, apart } = both([
      at(100, 1, '128 GB'),
      at(100, 2, '128 GB'),
      at(200, 3, '256 GB'),
      at(200, 4, '256 GB'),
      at(200, 5, '256 GB'),
    ]);
    expect(apart).toEqual([]);
    expect(keys(chip)).toEqual(['128gb', '256gb']);
  });

  it('asks nothing about two cheap 128 GB offers beside 256 GB at about 10000 (M3)', () => {
    const { chip, apart } = both([
      at(100, 1, '128 GB'),
      at(120, 2, '128 GB'),
      at(10_000, 3, '256 GB'),
      at(10_100, 4, '256 GB'),
      at(10_200, 5, '256 GB'),
    ]);
    expect(apart).toHaveLength(2);
    expect(chip).toEqual({ ask: false, reason: 'no_open_split' });
  });

  it('never takes a set-apart offer as a candidate, one store’s or not (round 5: no exception)', () => {
    const { chip, apart } = both([
      at(100, 1, '128 GB'),
      at(100, 1, '128 GB'),
      at(200, 2, '256 GB'),
      at(200, 3, '256 GB'),
      at(200, 4, '256 GB'),
    ]);
    expect(apart).toHaveLength(2);
    expect(chip).toEqual({ ask: false, reason: 'no_open_split' });
  });

  it('never lets an out-of-stock offer be a candidate', () => {
    const out = { observation: { availability: 'out' as const } };
    const { chip, apart } = both([
      at(100, 1, '128 GB'),
      at(100, 2, '128 GB'),
      at(200, 3, '256 GB', out),
      at(200, 4, '256 GB', out),
    ]);
    expect(apart).toEqual([]);
    expect(chip).toEqual({ ask: false, reason: 'no_open_split' });
  });
});

describe('review round 5: a malformed intent is a refusal, never a throw (C3)', () => {
  const good = [
    withOptions(100, { Storage: '128 GB' }),
    withOptions(100, { Storage: '128 GB' }),
    withOptions(130, { Storage: '256 GB' }),
    withOptions(130, { Storage: '256 GB' }),
  ];
  const ranked = rankResult({ intent: INTENT, listings: good });
  if (!ranked.ok) throw new Error(ranked.refusal.code);
  for (const [name, intent] of [
    [
      'a must-have whose attribute is a number',
      { currency: 'CAD', mustHave: [{ attribute: 5, value: 'x' }] },
    ],
    [
      'a must-have whose value is not text',
      { currency: 'CAD', mustHave: [{ attribute: 'storage', value: null }] },
    ],
    ['a must-have that is not an object', { currency: 'CAD', mustHave: ['storage'] }],
    ['no must-haves', { currency: 'CAD' }],
    ['a currency that is not a minor-unit code', { currency: 'nope', mustHave: [] }],
    ['an intent that is not an object', null],
  ] as const) {
    it(`refuses ${name}`, () => {
      const d = clarifyChip({
        intent: intent as unknown as ClarifyInput['intent'],
        listings: good,
        result: ranked.value,
      });
      expect(d).toMatchObject({ ask: false, reason: 'invalid_intent' });
    });
  }
});

describe('review round 6: the chip reads what rankResult placed, and refuses what it refuses', () => {
  const at = (price: number, storeId: number, storage: string, overrides: ListingOverrides = {}) =>
    withOptions(price, { Storage: storage }, { storeId, ...overrides });
  function run(listings: readonly RankListing[], intent: unknown = INTENT) {
    const ranked = rankResult({ intent: INTENT, listings });
    if (!ranked.ok) throw new Error(ranked.refusal.code);
    return {
      ranked: ranked.value,
      chip: clarifyChip({
        intent: intent as ClarifyInput['intent'],
        listings,
        result: ranked.value,
      }),
    };
  }

  it('never reads a malformed copy that shares a valid listing’s id (it was left out)', () => {
    const good = at(100, 1, 'a');
    const { observation: _dropped, ...rest } = { ...good, storeId: 'x' };
    const copy = rest as unknown as RankListing;
    const { ranked, chip } = run([good, copy]);
    expect(ranked.leftOut).toEqual({ count: 1, reason: 'no_usable_listing_id' });
    expect(chip).toEqual({ ask: false, reason: 'no_open_split' });
  });

  it('a left-out copy does not change the answer: four variants ask, with or without it', () => {
    const variant = { verdict: { relation: 'variant', decidedBy: 'rules' } } as const;
    const four = [
      at(100, 1, 'a', variant),
      at(100, 2, 'a', variant),
      at(130, 3, 'b', variant),
      at(130, 4, 'b', variant),
    ];
    const first = four[0] as RankListing;
    const copy = {
      ...first,
      storeId: 'bad',
      options: { Storage: 'c' },
      observation: { ...first.observation, effective: 1_000 },
    } as unknown as RankListing;
    const keys = (d: ClarifyDecision) => (d.ask ? d.chip.options.map((o) => o.key) : d.reason);
    expect(keys(run(four).chip)).toEqual(['a', 'b']);
    const withCopy = run([...four, copy]);
    expect(withCopy.ranked.leftOut).toEqual({ count: 1, reason: 'no_usable_listing_id' });
    expect(keys(withCopy.chip)).toEqual(['a', 'b']);
  });

  it('takes an outlier from the row’s exclusions, though the row sits apart for its budget', () => {
    // c at 27 is an outlier (agree 0, four stores above) and over the budget of 20, which is the
    // reason it sits apart: still never a candidate.
    const intent = { ...INTENT, budget: { amountMinor: 20, currency: 'CAD' as const } };
    const listings = [
      at(100, 2, 'a'),
      at(100, 3, 'a'),
      at(120, 4, 'b'),
      at(120, 5, 'b'),
      at(27, 1, 'c'),
    ];
    const ranked = rankResult({ intent, listings });
    if (!ranked.ok) throw new Error(ranked.refusal.code);
    const c = ranked.value.apart.find((r) => r.listingId === listings[4]?.listingId);
    expect(c).toMatchObject({ apart: 'over_budget', exclusions: ['over_budget', 'outlier'] });
    const d = clarifyChip({ intent, listings, result: ranked.value });
    expect(d.ask && d.chip.options.map((o) => o.key)).toEqual(['a', 'b']);
  });

  const good = [at(100, 1, 'a'), at(100, 2, 'a'), at(130, 3, 'b'), at(130, 4, 'b')];
  for (const [name, intent] of [
    ['location null', { ...INTENT, location: null }],
    ['a location that is not an object', { ...INTENT, location: 'CA' }],
    ['a location without a country', { ...INTENT, location: { postalCode: null } }],
    ['conditions null', { ...INTENT, conditions: null }],
    ['a condition outside its vocabulary', { ...INTENT, conditions: ['mint'] }],
    ['a budget that is not money', { ...INTENT, budget: 1_000 }],
    [
      'a budget in another currency',
      { ...INTENT, budget: { amountMinor: 1_000, currency: 'USD' } },
    ],
  ] as const) {
    it(`refuses an intent with ${name}, as rankResult does`, () => {
      expect(rankResult({ intent: intent as unknown as RankIntent, listings: good })).toMatchObject(
        {
          ok: false,
          refusal: { code: 'invalid_intent' },
        },
      );
      expect(run(good, intent).chip).toMatchObject({ ask: false, reason: 'invalid_intent' });
    });
  }

  it('takes an intent of only its currency and must-haves, as its type allows', () => {
    const d = run(good, { currency: 'CAD', mustHave: [] }).chip;
    expect(d.ask).toBe(true);
  });

  it('refuses an input that is not one, never throws', () => {
    const ranked = rankResult({ intent: INTENT, listings: good });
    if (!ranked.ok) throw new Error(ranked.refusal.code);
    for (const input of [
      null,
      { intent: INTENT, listings: null, result: ranked.value },
      { intent: INTENT, listings: good, result: null },
      { intent: INTENT, listings: good, result: { groups: null, apart: [] } },
    ]) {
      expect(clarifyChip(input as unknown as ClarifyInput)).toMatchObject({
        ask: false,
        reason: 'invalid_input',
      });
    }
  });
});
