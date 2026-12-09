// The coverage record of a search (S§2 invariant 8, S§4.2 `search_run.coverage_json`), folded
// from the pipeline's events one at a time. The state is a set of facts, so any order of the same
// events that respects causality gives the same record, and the record of any prefix is valid.
import type { CoverageRecord } from '@agentic-dasher/shared';
import type { CandidateDropReason } from '../discovery/candidates.ts';

/** A source of a search (S§5.6 step 2). A store's id may be learnt after its first event. */
export type CoverageSourceRef =
  | { readonly kind: 'catalog' }
  | { readonly kind: 'web_search'; readonly engine: string }
  | { readonly kind: 'store'; readonly host: string; readonly storeId?: number | null }
  | { readonly kind: 'marketplace'; readonly adapterId: string };

/**
 * What the pipeline reports. Causality: a source is enabled before it is attempted, and attempted
 * before anything else is reported of it; `run_cut` (the deadline or a cancel) is last, and every
 * attempted source that has not completed then counts as timed out. A listing is reported under
 * the source that read it, by its listing key (S§5.3), and counted once; a verified report wins
 * over an unpriced one. A dropped hit is reported under the engine that returned it, by the
 * pipeline's index for that hit.
 */
export type CoverageEvent =
  | {
      readonly type:
        | 'source_enabled'
        | 'source_attempted'
        | 'source_completed'
        | 'source_walled'
        | 'source_timed_out';
      readonly source: CoverageSourceRef;
    }
  | {
      readonly type: 'listing_unpriced' | 'listing_verified';
      readonly source: CoverageSourceRef;
      readonly listingKey: string;
    }
  | {
      readonly type: 'hit_dropped';
      readonly source: Extract<CoverageSourceRef, { readonly kind: 'web_search' }>;
      readonly hit: number;
      readonly reason: CandidateDropReason;
    }
  | { readonly type: 'run_cut' };

export const COVERAGE_REFUSALS = [
  'invalid_event', // Not an event of this shape, or an id, host or key outside its form.
  'not_enabled', // Attempted before it was enabled.
  'not_attempted', // A result of a source never attempted.
  'store_id_conflict', // One host reported with two store ids.
  'listing_key_conflict', // One listing key reported under two sources.
  'hit_conflict', // One hit dropped for two reasons.
  'too_many_sources', // Beyond the record's 500 sources.
  'after_cut', // An event after `run_cut`.
] as const;
export type CoverageRefusal = {
  readonly code: (typeof COVERAGE_REFUSALS)[number];
  readonly detail: string;
};

/** Opaque, immutable. */
export interface CoverageState {
  readonly cut: boolean;
  readonly sources: ReadonlyMap<string, unknown>;
}

export type CoverageFeed =
  | { readonly ok: true; readonly state: CoverageState }
  | { readonly ok: false; readonly refusal: CoverageRefusal };

export function startCoverage(): CoverageState {
  throw new Error('not implemented');
}

export function feedCoverage(_state: CoverageState, _event: CoverageEvent): CoverageFeed {
  throw new Error('not implemented');
}

export function coverageRecord(_state: CoverageState): CoverageRecord {
  throw new Error('not implemented');
}

/** Folds a whole log; refused events are returned with their index and leave the state as it was. */
export function buildCoverage(_events: readonly CoverageEvent[]): {
  readonly record: CoverageRecord;
  readonly refused: readonly { readonly index: number; readonly refusal: CoverageRefusal }[];
} {
  throw new Error('not implemented');
}
