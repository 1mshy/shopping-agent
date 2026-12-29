import { defineArea } from '../../harness.ts';
import { ownConditionCases } from './cases/own-condition.ts';
import type { OwnConditionCase } from './contract.ts';

export const area = defineArea<OwnConditionCase>({
  id: 'drop-own-condition',
  status: 'implemented',
  sources: [
    'Not ported from the predecessor: the review of PR 195 (P2-C4, 2026-12-29) found drops told of new goods because used ones had been dearer; the ruling of 2026-12-29 on P2-C4-f1 (docs/spec.md S§5.8 "Alert rules")',
    'cases/own-condition.ts: histories written for the unit, answered from the rule before the function existed; none was read from a store',
  ],
  cases: ownConditionCases,
});
