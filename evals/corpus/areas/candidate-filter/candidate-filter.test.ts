import {
  CANDIDATE_DROP_REASONS,
  deniedHost as coreDeniedHost,
  pickCandidates as corePickCandidates,
  productSignal as coreProductSignal,
} from '@agentic-dasher/core';
import { expect, test } from 'vitest';
import { corpusTests } from '../../harness.ts';
import { area } from './area.ts';
import {
  type CandidateFilterCase,
  type CandidatePick,
  type DeniedHost,
  DROP_REASONS,
  type PickCandidates,
  type ProductSignal,
  type ProductSignalOf,
} from './contract.ts';

const productSignal: ProductSignalOf = coreProductSignal;
const deniedHost: DeniedHost = coreDeniedHost;
const pickCandidates: PickCandidates = corePickCandidates;

test('candidate-filter: the drop reasons are the contract’s, in its order', () => {
  expect(CANDIDATE_DROP_REASONS).toEqual(DROP_REASONS);
});

/** Throws on malformed case data, so a bad case fails instead of counting as pending. */
function check(c: CandidateFilterCase): void {
  if (c.divergence !== undefined && c.specSilent) {
    throw new TypeError(`${c.id}: specSilent and divergence`);
  }
  if (c.subject !== 'pickCandidates') return;
  // Every hit is accounted for exactly once: one store's link, or one drop.
  const n = c.input.hits.length;
  const seen = new Set<number>();
  const note = (hit: number) => {
    if (!Number.isSafeInteger(hit) || hit < 0 || hit >= n || seen.has(hit)) {
      throw new TypeError(`${c.id}: hit ${hit} is out of range or accounted for twice`);
    }
    seen.add(hit);
  };
  const hosts = new Set<string>();
  for (const s of c.expected.stores) {
    if (hosts.has(s.host)) throw new TypeError(`${c.id}: store ${s.host} appears twice`);
    hosts.add(s.host);
    if (s.links.length === 0) throw new TypeError(`${c.id}: store ${s.host} has no link`);
    for (const l of s.links) note(l.hit);
  }
  let last = -1;
  for (const d of c.expected.dropped) {
    if (!DROP_REASONS.includes(d.reason))
      throw new TypeError(`${c.id}: unknown reason ${d.reason}`);
    if (d.hit <= last) throw new TypeError(`${c.id}: drops are not in hit order`);
    last = d.hit;
    note(d.hit);
  }
  if (seen.size !== n) throw new TypeError(`${c.id}: ${n - seen.size} hits are not accounted for`);
}

corpusTests(
  area,
  (c): ProductSignal | null | boolean | CandidatePick => {
    check(c);
    switch (c.subject) {
      case 'productSignal':
        return productSignal(c.input.url, c.input.query);
      case 'deniedHost':
        return deniedHost(c.input.host);
      case 'pickCandidates':
        return pickCandidates(c.input);
    }
  },
  (c, actual) => {
    expect(actual).toEqual(c.expected);
    if (c.subject === 'pickCandidates') {
      // Nothing of a hit's title or snippet reaches the result (S§5.3, S§2 invariant 1).
      const out = JSON.stringify(actual);
      for (const h of c.input.hits) {
        for (const text of [h.title, h.snippet]) {
          if (text.trim() !== '') expect(out).not.toContain(text);
        }
      }
    }
  },
);

test('candidate-filter: no case holds a float', () => {
  const floats = (value: unknown, path: string): string[] => {
    if (typeof value === 'number') return Number.isInteger(value) ? [] : [path];
    if (typeof value !== 'object' || value === null) return [];
    return Object.entries(value).flatMap(([k, v]) => floats(v, `${path}.${k}`));
  };
  expect(floats(area.cases, 'cases')).toEqual([]);
});
