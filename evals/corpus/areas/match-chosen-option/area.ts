// A page that sells several versions and has one chosen (P2-V6, S§5.4 "The chosen option speaks
// before the title"): the asked version chosen, the other one chosen, and options about something
// else. An area of its own because the cases are not ported, and because spike D's frozen dataset is
// the four ported matcher areas whole.
import { defineArea } from '../../harness.ts';
import { chosenOption } from './cases/chosen-option.ts';
import type { MatchCase } from './contract.ts';

export const area = defineArea<MatchCase>({
  id: 'match-chosen-option',
  status: 'implemented',
  sources: [
    'Not ported from the predecessor: two listings of the gold set (matcher-v1, dev split) and ' +
      'pairs made for the unit P2-V6 of 2026-12-29 from products and option names shops use',
  ],
  cases: chosenOption,
});
