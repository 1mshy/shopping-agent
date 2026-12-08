import { listingKey as coreListingKey } from '@agentic-dasher/core';
import { expect } from 'vitest';
import { corpusTests } from '../../harness.ts';
import { area } from './area.ts';
import type { ListingKey, ListingKeyCase } from './contract.ts';

const listingKey: ListingKey = coreListingKey;

/** Throws on malformed case data, so a bad case fails instead of counting as pending. */
function check(c: ListingKeyCase): void {
  if (c.divergence !== undefined && c.specSilent) {
    throw new TypeError(`${c.id}: specSilent and divergence`);
  }
  if (c.expected !== null && !/^(?:sku:[^:\s]+:.+|url:https?:\/\/\S+)$/.test(c.expected)) {
    throw new TypeError(`${c.id}: "${c.expected}" is not a listing key`);
  }
}

corpusTests(
  area,
  (c) => {
    check(c);
    return listingKey(c.input);
  },
  (c, actual) => {
    expect(actual).toBe(c.expected);
  },
);
