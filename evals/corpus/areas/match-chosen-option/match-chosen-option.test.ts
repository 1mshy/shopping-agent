import { matchListing } from '@agentic-dasher/core';
import { expect, test } from 'vitest';
import { corpusTests } from '../../harness.ts';
import { verifyMatch } from '../match-title-rules/verify.ts';
import { area } from './area.ts';
import { chosenOption } from './cases/chosen-option.ts';
import { checkCase, type MatchCase, type MatchOutput } from './contract.ts';

/** The subject: S§5.4 tiers 1-2 (packages/core matching) as a watch and the sweep call it. */
function runMatcher(c: MatchCase): MatchOutput {
  checkCase(c);
  return matchListing(c.input);
}

corpusTests(area, runMatcher, verifyMatch);

test.each(chosenOption)('$id: a search takes it for the product only when it is', (c) => {
  const exact = 'relation' in c.expected && c.expected.relation === 'exact';
  const found = matchListing(c.input, { openRejections: true });
  expect(found.relation === 'exact').toBe(exact);
});
