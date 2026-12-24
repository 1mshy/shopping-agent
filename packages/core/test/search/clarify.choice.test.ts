// P2-F6: an attribute that is not asked is passed over for the next, in the same order, unless its
// usable options still make a split of 15% or more and the question would name a step over 4 times.
import { describe, expect, it } from 'vitest';
import {
  type ClarifyDecision,
  type ClarifyInput,
  clarifyChip,
  type RankListing,
  rankResult,
} from '../../src/index.ts';
import { type Attribute, decide, decided, generate, ordered, own } from './clarify.choice.model.ts';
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

  it('passes over a split or a spread that the usable options no longer make', () => {
    const near = [
      ...split('Storage', [1_000, '128 GB'], [1_020, '128 GiB']),
      ...two(3_000, { Storage: '1 TB (€)' }),
    ];
    expect(asked(chip(near))).toBe('spread_under_threshold');
    expect(asked(chip([...near, ...SIZE]))).toEqual(['size', 'S', 'L']);
    const thin = [
      ...split('Storage', [1_000, '128 GB'], [3_000, '1 TB (€)']),
      listing(1_500, { options: { Storage: '256 GB' } }),
    ];
    expect(asked(chip(thin))).toBe('no_open_split');
    expect(asked(chip([...thin, ...SIZE]))).toEqual(['size', 'S', 'L']);
  });

  it('takes the step over the usable options: a dear refused value does not end the question', () => {
    const dear = (usable: number) => [
      ...split('Storage', [1_000, '128 GB'], [usable, '256 GB']),
      ...two(9_000, { Storage: '4 TB (€)' }),
    ];
    expect(asked(chip([...dear(1_050), ...SIZE]))).toEqual(['size', 'S', 'L']);
    expect(asked(chip([...dear(4_001), ...SIZE]))).toBe('step_too_large');
  });

  it('takes no value of an attribute when the check refuses the attribute for one of them', () => {
    // Two usable options stay beside the third, so they alone would make a question.
    const storage = [
      ...split('Storage', [1_000, '128 GB'], [2_000, '256 GB']),
      ...two(3_000, { Storage: '512 GB' }),
    ];
    for (const answer of ['intent', 'maybe']) {
      const mixed = ((_, label) => (label === '512 GB' ? answer : 'ok')) as Offerable;
      expect(asked(chip(storage, mixed))).toBe('not_refinable');
      expect(asked(chip([...storage, ...SIZE], mixed))).toEqual(['size', 'S', 'L']);
    }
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
  const refusesNothing = (all: readonly Attribute[]) =>
    all.every((a) => a.nameOk && a.values.every((v) => v.ok));

  // An explicit limit, as the inputs take a second or two on a busy machine; no assertion reads it.
  it('changes a decision only where options were refused, on 4,000 inputs', {
    timeout: 60_000,
  }, () => {
    const rand = generator(20_261_224);
    const seen = { kept: 0, nothingRefused: 0, silent: 0, newChips: 0, endedByStep: 0 };
    for (let i = 0; i < 4_000; i++) {
      const input = generate(rand);
      const at = JSON.stringify(input);
      const now = decided(input);
      const widest = decide(input, 'widest');
      expect(now, at).toEqual(decide(input, 'passed_over'));
      // What the widest split asked, it still asks.
      if (widest.ask) {
        seen.kept += 1;
        expect(now, at).toEqual(widest);
      }
      // With nothing refused, chip or reason, the decision is the one the frozen `clarifyChip`
      // makes, which knows no check.
      if (refusesNothing(input)) {
        seen.nothingRefused += 1;
        expect(now, at).toEqual(decided(input, frozenChip));
      }
      // With no chip, the reason is the widest split's; and where a later attribute would be asked
      // on its own, a step over 4 times came before it.
      const walked = ordered(input).map(own);
      const asks = walked.findIndex((d) => d.ask);
      const step = walked.findIndex((d) => !d.ask && d.reason === 'step_too_large');
      if (!now.ask) {
        seen.silent += 1;
        expect(now, at).toEqual(widest);
        if (asks >= 0) {
          seen.endedByStep += 1;
          expect(step >= 0 && step < asks, at).toBe(true);
        }
      }
      // A new chip is the first attribute's that asks, with no step before it, and never comes
      // where the widest split ends in one.
      if (now.ask && !widest.ask) {
        seen.newChips += 1;
        expect(widest.reason, at).not.toBe('step_too_large');
        expect(now, at).toEqual(walked[asks]);
        expect(step === -1 || step > asks, at).toBe(true);
      }
    }
    // Each property is met by inputs that can break it.
    for (const [name, n] of Object.entries(seen)) expect(n, name).toBeGreaterThan(100);
  });
});
