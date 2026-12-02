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

describe('a gone listing (S§5.8 gone listings)', () => {
  it('says why the page is gone and what the watch does about it', () => {
    expect(t.goneLine(t.goneReason.redirected_listing ?? null, 'Nov 29, 2026, 10:30 PM')).toBe(
      'Gone since Nov 29, 2026, 10:30 PM: the link now opens a list of products (a collection, category or search). It is checked once a week and comes back on its own if the page answers again; meanwhile the watch looks for the product again, on this store first.',
    );
    expect(t.goneLine(null, 'today')).toContain('the product page is gone');
    for (const reason of ['not_found', 'redirected_home', 'redirected_listing']) {
      expect(t.goneReason[reason], reason).toBeTruthy();
    }
  });
});
