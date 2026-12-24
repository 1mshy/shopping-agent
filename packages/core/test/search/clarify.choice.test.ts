// P2-F6: the chip's attribute is chosen among those whose options a refine can take. Each case has
// an attribute with the widest spread that a refine refuses, beside one it takes.
import { describe, expect, it } from 'vitest';
import { type ClarifyInput, clarifyChip, type RankListing, rankResult } from '../../src/index.ts';
import { INTENT, listing } from './fixtures.ts';

type Offerable = NonNullable<ClarifyInput['offerable']>;

/** A stand-in for the server's check: a currency sign is a value refused; `costume` an attribute. */
const refine: Offerable = (attribute, label) =>
  attribute.includes('cost') ? 'intent' : /\p{Sc}/u.test(label) ? 'value' : 'ok';

const two = (price: number, options: Record<string, string>): RankListing[] => [
  listing(price, { options }),
  listing(price, { options }),
];

function decide(listings: readonly RankListing[], offerable: Offerable) {
  const ranked = rankResult({ intent: INTENT, listings });
  if (!ranked.ok) throw new Error(ranked.refusal.code);
  return clarifyChip({ intent: INTENT, listings, result: ranked.value, offerable });
}

const SIZES = [...two(1_000, { Size: 'S' }), ...two(1_300, { Size: 'L' })];

describe('clarifyChip chooses among the attributes a refine can take (P2-F6)', () => {
  it('asks about size when no value of storage, the wider split, can be offered', () => {
    const listings = [
      ...two(1_000, { Storage: '1 TB (€)' }),
      ...two(2_000, { Storage: '2 TB (€)' }),
      ...SIZES,
    ];
    expect(decide(listings, refine)).toMatchObject({ ask: true, chip: { attribute: 'size' } });
  });

  it('asks about size when the name of the wider split is refused', () => {
    const listings = [
      ...two(1_000, { costume_cut: 'slim' }),
      ...two(2_000, { costume_cut: 'wide' }),
      ...SIZES,
    ];
    expect(decide(listings, refine)).toMatchObject({ ask: true, chip: { attribute: 'size' } });
  });
});
