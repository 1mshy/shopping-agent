// Properties over the live titles of cases/search-names.ts (P2-M1), beside its cases.
import { decideMatch, matchListing } from '@agentic-dasher/core';
import { describe, expect, it } from 'vitest';
import { DRIVE_TITLES, drive, PLANNED } from './cases/search-names.ts';
import { listing } from './contract.ts';

const NAMES = ['', ' NVMe SSD', ' SSD', ' M.2 NVMe SSD'].map((words) => PLANNED + words);
const MODELS = ['SN850X', 'WD_BLACK SN850X', 'WD_BLACK SN850X 2 TB'];

describe('category words in the asked name do not decide', () => {
  // The heatsink drive's part number (WDS200T2XHE) is only held to one verdict here, not to which:
  // the rules read a heatsink from words alone, and that is open (docs/spec.md S§5.4).
  it.each(Object.entries(DRIVE_TITLES))('%s has one verdict under every name', (_, title) => {
    for (const brand of [null, 'WD']) {
      const verdicts = NAMES.flatMap((name) =>
        MODELS.map(
          (model) =>
            matchListing({ asked: drive(name, { model }), listing: listing(title, { brand }) })
              .relation,
        ),
      );
      expect(new Set(verdicts).size, verdicts.join(', ')).toBe(1);
    }
  });
});

describe('known results, pinned so that a change to them is seen', () => {
  it('sn850x-2tb-s20: an SN850P under the field "WD_BLACK" is a variant (gold: other_model)', () => {
    const title =
      'WD_BLACK 2TB SN850P NVMe M.2 SSD Officially Licensed Storage Expansion for PS5 Consoles, ' +
      'up to 7300MB/s, with heatsink';
    const l = listing(title, { brand: 'WD_BLACK' });
    // other_line until the short name was the brand's own; no nearer to exact, and less right.
    expect(decideMatch({ asked: drive(PLANNED), listing: l })).toMatchObject({
      relation: 'variant',
      rule: 'code_sibling',
    });
  });
});
