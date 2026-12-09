// Builders and a seeded generator for the search tests. No dependency, the same data every run.
import type { RankIntent, RankListing, RankObservation } from '../../src/index.ts';

export const INTENT: RankIntent = {
  currency: 'CAD',
  location: { country: 'CA', postalCode: null },
  budget: null,
  conditions: ['new'],
  mustHave: [],
};

let next = 1;

/** A fresh id for listings, observations and stores. */
export function freshId(): number {
  return next++;
}

export type ListingOverrides = Omit<Partial<RankListing>, 'observation'> & {
  readonly observation?: Partial<RankObservation> | null;
};

/**
 * An exact, new, in-stock retail listing at a known store, priced `effective` CAD (no delivered
 * total) unless overridden. `observation: null` makes it a listing found without a price.
 */
export function listing(effective: number, overrides: ListingOverrides = {}): RankListing {
  const id = freshId();
  const { observation, ...rest } = overrides;
  return {
    listingId: id,
    storeId: 10_000 + id,
    host: `shop${id}.example.ca`,
    channel: 'retail',
    condition: 'new',
    trustTier: 'known',
    verdict: { relation: 'exact', decidedBy: 'rules' },
    ...rest,
    observation:
      observation === null
        ? null
        : {
            id: 50_000 + id,
            observedAt: '2026-12-08T10:00:00.000Z',
            currency: 'CAD',
            effective,
            landed: null,
            availability: 'in',
            ...observation,
          },
  };
}

/** Seeded linear congruential generator: deterministic, no dependency. */
export function generator(seed: number): (n: number) => number {
  let state = seed >>> 0;
  return (n: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return (state >>> 8) % n;
  };
}

export function pick<T>(rand: (n: number) => number, items: readonly T[]): T {
  return items[rand(items.length)] as T;
}

/** A Fisher-Yates shuffle with the given generator. */
export function shuffle<T>(rand: (n: number) => number, items: readonly T[]): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = rand(i + 1);
    [out[i], out[j]] = [out[j] as T, out[i] as T];
  }
  return out;
}
