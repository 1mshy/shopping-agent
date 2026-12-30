// Three forms of a listing the strict rules refuse and only the lenient reading takes for the asked
// product (P2-V4, S§5.4 "Two readings"), each with its nearest misses. An area of its own because the
// cases are not ported, and because spike D's frozen dataset is the four ported matcher areas whole.
import { defineArea } from '../../harness.ts';
import { lenientForms } from './cases/lenient-forms.ts';
import type { MatchCase } from './contract.ts';

export const area = defineArea<MatchCase>({
  id: 'match-lenient-forms',
  status: 'implemented',
  sources: [
    'Not ported from the predecessor: listings read by the search eval run dev-20261229-t1 of ' +
      '2026-12-29 (dev products) and near misses made from them by the unit P2-V4',
  ],
  cases: lenientForms,
});
