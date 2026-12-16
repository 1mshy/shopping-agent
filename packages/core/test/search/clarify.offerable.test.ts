// P2-F5 item 1: one decision over the options that can be offered. With `offerable`, the chosen
// attribute's options are reduced to those a refine can take before the spread, the step and the
// thresholds are decided; with none, the chip is exactly main's (a differential test against a
// frozen copy of it).
import { describe, expect, it } from 'vitest';
import {
  type ClarifyDecision,
  type ClarifyInput,
  clarifyChip,
  type RankListing,
  rankResult,
} from '../../src/index.ts';
import { clarifyChip as mainChip } from './clarify.main.ts';
import { generator, INTENT, listing, pick } from './fixtures.ts';

type Offerable = NonNullable<ClarifyInput['offerable']>;

/** A stand-in for the server's check: a currency sign is a value refused; `costume` an attribute. */
const refine: Offerable = (attribute, label) =>
  attribute.includes('cost') ? 'intent' : /\p{Sc}/u.test(label) ? 'value' : 'ok';

const two = (price: number, options: Record<string, string>) => [
  listing(price, { options }),
  listing(price, { options }),
];

function decide(listings: readonly RankListing[], offerable?: Offerable): ClarifyDecision {
  const ranked = rankResult({ intent: INTENT, listings });
  if (!ranked.ok) throw new Error(ranked.refusal.code);
  return clarifyChip({
    intent: { currency: INTENT.currency, mustHave: [] },
    listings,
    result: ranked.value,
    ...(offerable === undefined ? {} : { offerable }),
  });
}

const labels = (d: ClarifyDecision) => (d.ask ? d.chip.options.map((o) => o.label) : d);

describe('clarifyChip with `offerable` (P2-F5 item 1)', () => {
  it('decides the spread over the options it can offer: 128 GB, 128 GiB and a € edition', () => {
    const listings = [
      ...two(1_000, { Storage: '128 GB' }),
      ...two(1_020, { Storage: '128 GiB' }),
      ...two(3_000, { Storage: '1 TB (€ edition)' }),
    ];
    // Without it, the chip asks over all three at a spread of 20,000 bp.
    expect(decide(listings)).toMatchObject({ ask: true, chip: { spreadBp: 20_000 } });
    expect(decide(listings, refine)).toEqual({ ask: false, reason: 'spread_under_threshold' });
  });

  it('asks over two offerable options with their own spread and step', () => {
    const listings = [
      ...two(1_000, { Storage: '128GB' }),
      ...two(2_000, { Storage: '256GB' }),
      ...two(3_000, { Storage: '1 TB (€ edition)' }),
    ];
    const d = decide(listings, refine);
    expect(labels(d)).toEqual(['128GB', '256GB']);
    expect(d).toMatchObject({ ask: true, chip: { attribute: 'storage', spreadBp: 10_000 } });
  });

  it('decides the step over the offerable options: a dear refused one does not block', () => {
    const listings = [
      ...two(1_000, { Storage: '128GB' }),
      ...two(2_000, { Storage: '256GB' }),
      ...two(9_000, { Storage: '4 TB (€)' }),
    ];
    expect(decide(listings)).toEqual({ ask: false, reason: 'step_too_large' });
    expect(labels(decide(listings, refine))).toEqual(['128GB', '256GB']);
  });

  it('does not ask with one offerable option of three: options_too_long', () => {
    const listings = [
      ...two(1_000, { Storage: '128GB' }),
      ...two(2_000, { Storage: '1 TB (€)' }),
      ...two(3_000, { Storage: '2 TB (€)' }),
    ];
    expect(decide(listings, refine)).toEqual({ ask: false, reason: 'options_too_long' });
  });

  it('does not ask when no value is offerable for its values: options_too_long', () => {
    const listings = [
      ...two(1_000, { Storage: '1 TB (€)' }),
      ...two(2_000, { Storage: '2 TB (€)' }),
    ];
    expect(decide(listings, refine)).toEqual({ ask: false, reason: 'options_too_long' });
  });

  it('does not ask when the attribute cannot be a must-have: not_refinable', () => {
    const listings = [...two(1_000, { costume_size: 'S' }), ...two(2_000, { costume_size: 'M' })];
    expect(decide(listings)).toMatchObject({ ask: true, chip: { attribute: 'costume_size' } });
    expect(decide(listings, refine)).toEqual({ ask: false, reason: 'not_refinable' });
  });

  it('takes any other answer as intent (fail-safe)', () => {
    const listings = [...two(1_000, { Storage: '128GB' }), ...two(2_000, { Storage: '256GB' })];
    const odd = (() => 'maybe') as unknown as Offerable;
    expect(decide(listings, odd)).toEqual({ ask: false, reason: 'not_refinable' });
  });

  it('keeps the structural checks over every value: names that differ still block', () => {
    const listings = [
      ...two(1_000, { Storage: '128 GB' }),
      ...two(2_000, { Storage: '256 GB' }),
      ...two(1_000, { Capacity: '128GB' }),
      ...two(2_000, { Capacity: '1 TB (€)' }),
    ];
    expect(decide(listings, refine)).toEqual({ ask: false, reason: 'attribute_names_differ' });
  });

  it('is no split when the offerable options leave fewer than two groups of two', () => {
    const listings = [
      ...two(1_000, { Storage: '128GB' }),
      listing(1_500, { options: { Storage: '256GB' } }),
      ...two(2_000, { Storage: '1 TB (€)' }),
    ];
    expect(decide(listings, refine)).toEqual({ ask: false, reason: 'no_open_split' });
  });
});

describe('clarifyChip with no `offerable` is main’s (differential)', () => {
  // Mostly one attribute per value pool, so the asking path is reached; some overlap and noise
  // so the refusals are reached too.
  const POOLS: Record<string, readonly string[]> = {
    Storage: ['128 GB', '128GB', '256 GB', '512 GB', '1 TB (€ edition)', '$5', ''],
    Size: ['S', 'M', 'L', '256 GB'],
    Colour: ['Red', 'Blue'],
    costume_size: ['XS', 'XL'],
  };
  const PRICES = [999, 1_000, 1_020, 1_150, 1_500, 2_000, 3_000, 4_100, 9_000, 0];

  function randomListings(rand: (n: number) => number): RankListing[] {
    const out: RankListing[] = [];
    const n = 2 + rand(14);
    const names = Object.keys(POOLS);
    for (let i = 0; i < n; i++) {
      const options: Record<string, string> = {};
      for (let k = 1 + rand(2); k > 0; k--) {
        const name = pick(rand, names);
        options[name] = pick(rand, POOLS[name] ?? []);
      }
      out.push(
        listing(pick(rand, PRICES), {
          options,
          verdict: {
            relation: rand(6) === 0 ? 'other_model' : pick(rand, ['exact', 'variant'] as const),
            decidedBy: 'rules',
          },
          condition: rand(6) === 0 ? 'used_good' : pick(rand, ['new', 'unknown'] as const),
          ...(rand(12) === 0 ? { trustTier: 'blocked' as const } : {}),
        }),
      );
    }
    return out;
  }

  it('gives main’s decision on 3,000 random inputs, and so does an offerable that says ok', () => {
    const rand = generator(20_261_216);
    let asked = 0;
    for (let i = 0; i < 3_000; i++) {
      const listings = randomListings(rand);
      const mustHave = rand(4) === 0 ? [{ attribute: 'storage', value: '256 GB' }] : [];
      const ranked = rankResult({ intent: { ...INTENT, mustHave }, listings });
      if (!ranked.ok) throw new Error(ranked.refusal.code);
      const input = {
        intent: { currency: INTENT.currency, mustHave },
        listings,
        result: ranked.value,
      };
      const main = mainChip(input);
      expect(clarifyChip(input)).toEqual(main);
      expect(clarifyChip({ ...input, offerable: () => 'ok' })).toEqual(main);
      if (main.ask) asked += 1;
    }
    // The inputs reach the asking path, not only the refusals.
    expect(asked).toBeGreaterThan(50);
  });
});
