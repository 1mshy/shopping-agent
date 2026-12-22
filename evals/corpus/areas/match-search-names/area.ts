// The asked side as a search's planner writes it, against titles the live search eval read (P2-M1,
// S§5.4 "What stands beside the model code"). An area of its own because these cases are not ported,
// and because spike D's frozen dataset (evals/judge-spike) is the four ported matcher areas whole.
import { defineArea } from '../../harness.ts';
import { searchNames } from './cases/search-names.ts';
import type { MatchCase } from './contract.ts';

export const area = defineArea<MatchCase>({
  id: 'match-search-names',
  status: 'implemented',
  sources: [
    'Not ported from the predecessor: titles read by two live runs of the search eval on ' +
      '2026-12-22 (stores left out), gold labels of the dev split of matcher-v1, and short titles ' +
      'cut from those by the unit P2-M1',
  ],
  cases: searchNames,
});
