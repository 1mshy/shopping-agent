import { defineArea } from '../../harness.ts';
import { adjustedCases } from './cases/endings-and-joins.ts';
import { measuredCases } from './cases/measured.ts';
import { namedCases } from './cases/named.ts';
import { placedCases } from './cases/placed.ts';
import { titleCases } from './cases/titles.ts';
import type { TitleConditionCase } from './contract.ts';

export const area = defineArea<TitleConditionCase>({
  id: 'title-condition',
  status: 'implemented',
  sources: [
    'Not ported from the predecessor: the ruling of 2026-12-22 for P2-C1 (docs/spec.md S§5.5 "Title signal"), after two searches for new were headlined by a refurbished offer, on 2026-12-16 and 2026-12-22',
    'cases/named.ts: the titles the ruling names, with the answers it gives',
    "cases/endings-and-joins.ts: the titles the ruling's last adjustment names (PR 92)",
    'cases/measured.ts: a title for each word and spelling the reviews of PR 92 and PR 95 found missing, with look-alikes (P2-C1-f1)',
    'cases/placed.ts: the one word added after the review of PR 123, the new products the words left out would hit, and what is missed without them',
    'cases/titles.ts: titles written for the unit, answered from the rule before the function existed; none was read from a store',
  ],
  cases: [...namedCases, ...adjustedCases, ...measuredCases, ...placedCases, ...titleCases],
});
