import type { Condition } from '@agentic-dasher/shared';
import type { OwnConditionCase, ReadStep } from '../contract.ts';

/** `n` reads alike. */
const at = (
  stated: Condition,
  price: number,
  n = 1,
  more: Partial<ReadStep> = {},
): readonly ReadStep[] => Array.from({ length: n }, () => ({ stated, price, ...more }));

export const ownConditionCases: readonly OwnConditionCase[] = [
  {
    id: 'used-then-cheaper-new',
    what: 'Used at 300 four times, then new at 200',
    reads: [...at('used', 30_000, 4), ...at('new', 20_000, 2)],
    expected: false,
    why: 'The new item never cost more: the fault the review of PR 195 named.',
  },
  {
    id: 'refurbished-then-cheaper-new',
    what: 'Refurbished at 300 four times, then new at 200',
    reads: [...at('refurbished', 30_000, 4), ...at('new', 20_000, 2)],
    expected: false,
    why: 'The rule is about any two conditions, not about used goods.',
  },
  {
    id: 'stray-used-among-new-at-the-old-price',
    what: 'New at 200, one read that says used at 200, then new at 150',
    reads: [...at('new', 20_000, 3), ...at('used', 20_000), ...at('new', 15_000, 2)],
    expected: true,
    why: 'The new item was at 200; one stray word takes nothing from that.',
  },
  {
    id: 'stray-used-at-the-new-price',
    what: 'New at 200, one read that says used at 150, then new at 150',
    reads: [...at('new', 20_000, 3), ...at('used', 15_000), ...at('new', 15_000)],
    expected: true,
    why: 'The fall began at the read with the stray word; the new item was at 200 before it.',
  },
  {
    id: 'dearer-before-any-statement',
    what: 'A page that stated nothing at 300, then new at 200',
    reads: [...at('unknown', 30_000, 3), ...at('new', 20_000, 2)],
    expected: true,
    why: 'What was read before any statement can be of any goods, so it counts, as it did.',
  },
  {
    id: 'silence-keeps-the-last-statement',
    what: 'Used at 300, then the page states nothing at 200',
    reads: [...at('used', 30_000, 2), ...at('unknown', 20_000, 3)],
    expected: true,
    why: 'A read that states nothing says nothing of a change: the goods are the used ones still.',
  },
  {
    id: 'page-that-never-states-one',
    what: 'A page that never states a condition falls from 300 to 200',
    reads: [...at('unknown', 30_000, 3), ...at('unknown', 20_000, 2)],
    expected: true,
    why: "The owner's ruling of 2026-11-29: an unknown condition does not stop a drop alert.",
  },
  {
    id: 'dearer-only-while-out-of-stock',
    what: 'New at 300 but sold out, used at 300, then new at 200',
    reads: [
      ...at('new', 30_000, 1, { availability: 'out' }),
      ...at('used', 30_000, 3),
      ...at('new', 20_000, 2),
    ],
    expected: false,
    why: 'The price of a sold-out page is often a placeholder; no rule compares with it.',
  },
  {
    id: 'grades-of-used-are-one-condition',
    what: 'Used, good, at 300, then used with no grade at 200',
    reads: [...at('used_good', 30_000, 3), ...at('used', 20_000, 2)],
    expected: true,
    why: 'A page that drops or changes the grade sells used goods still.',
  },
  {
    id: 'stated-before-the-window',
    what: 'The window begins with silent reads at 300 of a page that had said used, then new at 200',
    statedBefore: 'used',
    reads: [...at('unknown', 30_000, 3), ...at('new', 20_000, 2)],
    expected: false,
    why: 'Silence keeps the last statement, also one from before the reads looked at.',
  },
  {
    id: 'dearer-by-another-method',
    what: 'New at 300 by another reader method, used at 300, then new at 200',
    reads: [
      ...at('new', 30_000, 1, { otherMethod: true }),
      ...at('used', 30_000, 3),
      ...at('new', 20_000, 2),
    ],
    expected: true,
    why: 'The new item did cost more, by whatever method that was read.',
  },
  {
    id: 'dearer-in-another-currency',
    what: 'New at 300 in another currency, used at 300, then new at 200',
    reads: [
      ...at('new', 30_000, 1, { currency: 'USD' }),
      ...at('used', 30_000, 3),
      ...at('new', 20_000, 2),
    ],
    expected: false,
    why: 'Amounts in two currencies are never compared (S§2 invariant 1).',
  },
  {
    id: 'never-below-its-own-price',
    what: 'New at 200, used at 300, then new at 200 again',
    reads: [...at('new', 20_000), ...at('used', 30_000, 4), ...at('new', 20_000, 2)],
    expected: false,
    why: 'The same price as before is not a dearer one.',
  },
  {
    id: 'stated-while-out-of-stock',
    what: 'New at 300, a sold-out read that says used, then the page states nothing at 200',
    reads: [
      ...at('new', 30_000, 3),
      ...at('used', 30_000, 1, { availability: 'out' }),
      ...at('unknown', 20_000, 2),
    ],
    expected: false,
    why: 'A sold-out page still says what it sells; only its price is no earlier price.',
  },
  {
    id: 'stated-in-another-currency',
    what: 'New at 300, a read in another currency that says used, then nothing stated at 200',
    reads: [
      ...at('new', 30_000, 3),
      ...at('used', 30_000, 1, { currency: 'USD' }),
      ...at('unknown', 20_000, 2),
    ],
    expected: false,
    why: 'The currency says how a price is compared, not whether the page was understood.',
  },
  {
    id: 'used-then-cheaper-for-parts',
    what: 'Used at 300 four times, then for parts at 200',
    reads: [...at('used', 30_000, 4), ...at('for_parts', 20_000, 2)],
    expected: false,
    why: 'What is sold for parts is no grade of used goods: it need not work.',
  },
  {
    id: 'refurbished-then-cheaper-open-box',
    what: 'Refurbished at 300 four times, then open box at 200',
    reads: [...at('refurbished', 30_000, 4), ...at('open_box', 20_000, 2)],
    expected: false,
    why: 'Two conditions, though neither is new and neither is used.',
  },
];
