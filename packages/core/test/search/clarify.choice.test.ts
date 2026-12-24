// P2-F6: an attribute is passed over only when a refine takes too few of its options, or none of
// them; then the next one is decided, in the same order. Every other reason ends the question.
import { describe, expect, it } from 'vitest';
import {
  type ClarifyDecision,
  type ClarifyInput,
  clarifyChip,
  type RankListing,
  rankResult,
} from '../../src/index.ts';
import {
  type Attribute,
  type Decision,
  decide,
  decided,
  generate,
  listingsOf,
  ordered,
  own,
} from './clarify.choice.model.ts';
import { clarifyChip as frozenChip } from './clarify.main.ts';
import { generator, INTENT, listing } from './fixtures.ts';

type Offerable = NonNullable<ClarifyInput['offerable']>;

/** A stand-in for the server's check: a currency sign is a value refused; `costume` an attribute. */
const refine: Offerable = (attribute, label) =>
  attribute.includes('cost') ? 'intent' : /\p{Sc}/u.test(label) ? 'value' : 'ok';

/** Two offers; variants, so that a wide price step sets none of them apart. */
const two = (price: number, options: Record<string, string>): RankListing[] =>
  [0, 1].map(() =>
    listing(price, { options, verdict: { relation: 'variant', decidedBy: 'rules' } }),
  );
const split = (name: string, cheap: [number, string], dear: [number, string]) => [
  ...two(cheap[0], { [name]: cheap[1] }),
  ...two(dear[0], { [name]: dear[1] }),
];

function chip(listings: readonly RankListing[], offerable: Offerable = refine): ClarifyDecision {
  const ranked = rankResult({ intent: INTENT, listings });
  if (!ranked.ok) throw new Error(ranked.refusal.code);
  return clarifyChip({ intent: INTENT, listings, result: ranked.value, offerable });
}
const asked = (d: ClarifyDecision) =>
  d.ask ? [d.chip.attribute, ...d.chip.options.map((o) => o.label)] : d.reason;

const SIZE = split('Size', [1_000, 'S'], [1_300, 'L']);
const EURO = split('Storage', [1_000, '1 TB (€)'], [2_000, '2 TB (€)']);
const COSTUME = split('costume_cut', [1_000, 'slim'], [3_000, 'wide']);

describe('which attribute the chip asks about, with `offerable` (P2-F6)', () => {
  it('passes over the widest split when a refine takes too few of its options', () => {
    expect(asked(chip(EURO))).toBe('options_too_long');
    const d = chip([...EURO, ...SIZE]);
    expect(asked(d)).toEqual(['size', 'S', 'L']);
    // The spread is the asked attribute's own.
    expect(d).toMatchObject({ chip: { spreadBp: 3_000 } });
  });

  it('passes over the widest split when a refine takes none of its values', () => {
    expect(asked(chip(COSTUME))).toBe('not_refinable');
    expect(asked(chip([...COSTUME, ...SIZE]))).toEqual(['size', 'S', 'L']);
  });

  it('passes over several, and offers only the usable options of the one it asks about', () => {
    const memory = [
      ...split('Memory', [1_000, '8 GB'], [1_300, '16 GB']),
      ...two(1_250, { Memory: '12 GB ($20 off)' }),
    ];
    expect(asked(chip([...memory, ...COSTUME, ...EURO]))).toEqual(['memory', '8 GB', '16 GB']);
  });

  it('goes by the spread over every value, then the name', () => {
    // Length's usable options are the wider pair; size is the wider split over every value.
    const length = split('Length', [1_000, 'short'], [1_500, 'long']);
    const size = [...split('Size', [1_000, 'S'], [1_200, 'L']), ...two(1_900, { Size: 'XL (€)' })];
    expect(asked(chip([...length, ...size, ...EURO]))).toEqual(['size', 'S', 'L']);
    const tied = split('Memory', [1_000, '8 GB'], [1_300, '16 GB']);
    expect(asked(chip([...SIZE, ...tied, ...EURO]))).toEqual(['memory', '8 GB', '16 GB']);
  });

  it('ends at a step over 4 times, though a narrower split would be asked', () => {
    const capacity = split('Capacity', [100, '128 GB'], [500, '1 TB']);
    const size = split('Size', [100, 'S'], [115, 'L']);
    expect(asked(chip(size))).toEqual(['size', 'S', 'L']);
    expect(asked(chip([...capacity, ...size]))).toBe('step_too_large');
    // After an attribute passed over too, and the reason stays the widest split's.
    const costume = split('costume_cut', [100, 'slim'], [600, 'wide']);
    expect(asked(chip([...costume, ...capacity, ...size]))).toBe('not_refinable');
  });

  it('ends at a split or a spread that the usable options no longer make', () => {
    const near = [
      ...split('Storage', [1_000, '128 GB'], [1_020, '128 GiB']),
      ...two(3_000, { Storage: '1 TB (€)' }),
    ];
    expect(asked(chip([...near, ...SIZE]))).toBe('spread_under_threshold');
    const thin = [
      ...split('Storage', [1_000, '128 GB'], [3_000, '1 TB (€)']),
      listing(1_500, { options: { Storage: '256 GB' } }),
    ];
    expect(asked(chip([...thin, ...SIZE]))).toBe('no_open_split');
  });

  it('gives the reason of the widest split when none is asked', () => {
    expect(asked(chip([...EURO, ...COSTUME]))).toBe('not_refinable');
    const costume = split('costume_cut', [1_000, 'slim'], [1_300, 'wide']);
    expect(asked(chip([...EURO, ...costume]))).toBe('options_too_long');
  });

  it('never goes on to one of two names that share a value', () => {
    const capacity = split('Capacity', [1_000, '8 GB'], [1_300, '16 GB']);
    const memory = split('Memory', [1_000, '8 GB'], [1_300, '16 GB']);
    expect(asked(chip([...EURO, ...capacity]))).toEqual(['capacity', '8 GB', '16 GB']);
    expect(asked(chip([...EURO, ...capacity, ...memory]))).toBe('options_too_long');
  });
});

describe('the choice over generated inputs (P2-F6)', () => {
  const PASSED_OVER = ['options_too_long', 'not_refinable'];
  const refusesNothing = (all: readonly Attribute[]) =>
    all.every((a) => a.nameOk && a.values.every((v) => v.ok));

  /** The frozen `clarifyChip` from before there was a check, on the same attributes. */
  function frozen(all: readonly Attribute[]): Decision {
    const listings = listingsOf(all);
    const ranked = rankResult({ intent: INTENT, listings });
    if (!ranked.ok) throw new Error(ranked.refusal.code);
    const d = frozenChip({ intent: INTENT, listings, result: ranked.value });
    if (!d.ask) return { ask: false, reason: d.reason };
    const { attribute, options, spreadBp } = d.chip;
    return { ask: true, attribute, labels: options.map((o) => o.label), spreadBp };
  }

  it('changes a decision only where the widest split was refused, on 4,000 inputs', () => {
    const rand = generator(20_261_224);
    const seen = { kept: 0, nothingRefused: 0, silent: 0, newChips: 0 };
    for (let i = 0; i < 4_000; i++) {
      const input = generate(rand);
      const at = JSON.stringify(input);
      const now = decided(input);
      const widest = decide(input, 'widest');
      expect(now, at).toEqual(decide(input, 'passed_over'));
      // (a) What the widest split asked, it still asks.
      if (widest.ask) {
        seen.kept += 1;
        expect(now, at).toEqual(widest);
      }
      // (c) With nothing refused, chip or reason, the decision is the one made with no check.
      if (refusesNothing(input)) {
        seen.nothingRefused += 1;
        expect(now, at).toEqual(frozen(input));
      }
      // (d) With no chip, the reason is the widest split's.
      if (!now.ask) {
        seen.silent += 1;
        expect(now, at).toEqual(widest);
      }
      // (e) A new chip: only past a refused attribute, and the first that asks.
      if (now.ask && !widest.ask) {
        seen.newChips += 1;
        expect(PASSED_OVER, at).toContain(widest.reason);
        expect(now, at).toEqual(
          ordered(input)
            .map(own)
            .find((d) => d.ask),
        );
      }
    }
    // Each property is met by inputs that can break it.
    for (const [name, n] of Object.entries(seen)) expect(n, name).toBeGreaterThan(100);
  });
});
