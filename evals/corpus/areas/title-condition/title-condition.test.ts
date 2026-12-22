import { titleConditionOf as coreTitleConditionOf } from '@agentic-dasher/core';
import { expect, test } from 'vitest';
import { corpusTests } from '../../harness.ts';
import { area } from './area.ts';
import type { TitleConditionOf } from './contract.ts';

const titleConditionOf: TitleConditionOf = coreTitleConditionOf;

corpusTests(
  area,
  (c) => titleConditionOf(c.title, c.asked),
  (c, actual) => expect(actual).toBe(c.expected),
);

test('title-condition: a shopper’s answer is noted only where it differs from the rule’s', () => {
  for (const c of area.cases) {
    if (c.shopper !== undefined) expect(c.shopper.answer, c.id).not.toBe(c.expected);
  }
});
