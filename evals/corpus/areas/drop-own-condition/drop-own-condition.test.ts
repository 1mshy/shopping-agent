import { type AlertObservedRead, wasDearerInItsCondition } from '@agentic-dasher/core';
import { Timestamp } from '@agentic-dasher/shared';
import { expect } from 'vitest';
import { corpusTests } from '../../harness.ts';
import { area } from './area.ts';
import type { ReadStep } from './contract.ts';

const read = (step: ReadStep, i: number): AlertObservedRead => {
  if (!Number.isSafeInteger(step.price)) throw new TypeError(`${step.price} is not an integer`);
  return {
    kind: 'observation',
    observationId: i + 1,
    observedAt: Timestamp.parse(new Date(Date.UTC(2026, 10, 1 + i)).toISOString()),
    currency: step.currency ?? 'CAD',
    price: step.price,
    availability: step.availability ?? 'in',
    readPath: step.otherMethod ? 'microdata' : 'json_ld',
    rung: 'http',
    statedCondition: step.stated,
  };
};

corpusTests(
  area,
  (c) =>
    wasDearerInItsCondition({ reads: c.reads.map(read), statedBefore: c.statedBefore ?? null }),
  (c, actual) => expect(actual).toBe(c.expected),
);
