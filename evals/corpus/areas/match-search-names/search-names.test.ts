// Properties over the live titles of cases/search-names.ts (P2-M1), beside its cases.
import { decideMatch } from '@agentic-dasher/core';
import { describe, expect, it } from 'vitest';
import { DRIVE_TITLES, drive, PLANNED } from './cases/search-names.ts';
import { listing } from './contract.ts';

const NAMES = ['', ' NVMe SSD', ' SSD', ' M.2 NVMe SSD'].map((words) => PLANNED + words);
const SEARCH = { openRejections: true };

describe('category words in the asked name', () => {
  it.each(Object.entries(DRIVE_TITLES))(
    '%s: what one name confirms, no other name rejects in a search',
    (_, title) => {
      const verdicts = NAMES.map(
        (name) => decideMatch({ asked: drive(name), listing: listing(title) }, SEARCH).relation,
      );
      if (verdicts.includes('exact')) {
        for (const v of verdicts) expect(['exact', 'unknown']).toContain(v);
      }
    },
  );

  it('OPEN: they still move a verdict, from exact to unknown', () => {
    const verdict = (name: string) =>
      decideMatch({ asked: drive(name), listing: listing(DRIVE_TITLES.partNumberFirst) }, SEARCH);
    expect(verdict(PLANNED).relation).toBe('exact');
    expect(verdict(`${PLANNED} SSD`)).toMatchObject({ relation: 'unknown', rule: 'lenient_only' });
  });
});

describe('the older drive asked, the newer one listed (SN850 against SN850X)', () => {
  const verdict = (name: string, title: string, brand: string | null = null) =>
    decideMatch(
      { asked: drive(name, { model: 'SN850' }), listing: listing(title, { brand }) },
      SEARCH,
    ).relation;

  it.each([
    ['Western Digital SN850 2TB', 'WD_BLACK SN850X 2TB', 'other_line'],
    ['Western Digital SN850 2TB', 'WD_BLACK 2TB SN850X', 'other_line'],
    ['WD_BLACK SN850 2 TB', 'WD_BLACK SN850X 2TB', 'other_model'],
    ['WD_BLACK SN850 2 TB', 'WD_BLACK 2TB SN850X', 'unknown'],
  ])('"%s" against "%s" is not exact', (name, title, relation) => {
    expect(verdict(name, title)).toBe(relation);
  });

  it('OPEN, a wrong exact: a longer code beside the brand written out still confirms', () => {
    expect(verdict('Western Digital SN850 2TB', 'Western Digital 2TB SN850X')).toBe('exact');
  });
});
