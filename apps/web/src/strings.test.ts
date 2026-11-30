import { describe, expect, it } from 'vitest';
import { t } from './strings.ts';

describe('the tracked variant line (S§5.12)', () => {
  it('says how the variant was chosen', () => {
    expect(t.trackingVariant('A1 mini', 'default')).toBe(
      'Tracking: A1 mini, picked as the plain product',
    );
    expect(t.trackingVariant('A1 mini Combo', 'person')).toBe(
      'Tracking: A1 mini Combo, chosen by you',
    );
    expect(t.trackingVariant('Red', 'link')).toBe('Tracking: Red');
    expect(t.trackingVariant(null, 'link')).toBe('Tracking: a variant not named yet');
  });
});
