import { matchListing } from '@agentic-dasher/core';
import { expect, test } from 'vitest';
import { corpusTests } from '../../harness.ts';
import { verifyMatch } from '../match-title-rules/verify.ts';
import { area } from './area.ts';
import { lenientForms } from './cases/lenient-forms.ts';
import { checkCase, type MatchCase, type MatchOutput } from './contract.ts';

/** The subject: S§5.4 tiers 1-2 (packages/core matching) as the search pipeline calls it. */
function runMatcher(c: MatchCase): MatchOutput {
  checkCase(c);
  return matchListing(c.input, { openRejections: true });
}

corpusTests(area, runMatcher, verifyMatch);

test.each(lenientForms)('$id: every other caller gets $elsewhere', (c) => {
  expect(matchListing(c.input).relation).toBe(c.elsewhere);
});
