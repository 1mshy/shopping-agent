// The coverage record of a search (S§2 invariant 8, S§4.2 `search_run.coverage_json`), folded
// from the pipeline's events one at a time. The state is a set of facts, so any order of the same
// events that respects causality gives the same record, and the record of any prefix is valid.
import { type CoverageRecord, Host, Id, SourceId } from '@agentic-dasher/shared';
import { CANDIDATE_DROP_REASONS, type CandidateDropReason } from '../discovery/candidates.ts';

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

/** What has been reported of one source: facts only, so their order does not matter. */
interface SourceFacts {
  readonly ref: CoverageSourceRef;
  readonly storeId: number | null;
  readonly enabled: boolean;
  readonly attempted: boolean;
  readonly completed: boolean;
  readonly walled: boolean;
  readonly timedOut: boolean;
  /** Listing key → verified. */
  readonly listings: ReadonlyMap<string, boolean>;
  /** Dropped hit index → reason (web search only). */
  readonly hits: ReadonlyMap<number, CandidateDropReason>;
}

/** Immutable: feeding returns a new state and leaves the one given as it was. */
export interface CoverageState {
  readonly cut: boolean;
  readonly sources: ReadonlyMap<string, SourceFacts>;
}

export type CoverageFeed =
  | { readonly ok: true; readonly state: CoverageState }
  | { readonly ok: false; readonly refusal: CoverageRefusal };

const MAX_SOURCES = 500;
const MAX_KEY_LENGTH = 4096;
const KIND_ORDER = ['catalog', 'web_search', 'store', 'marketplace'] as const;

function refuse(code: CoverageRefusal['code'], detail: string): CoverageFeed {
  return { ok: false, refusal: { code, detail } };
}

/** The source's key (as the shared schema keys it), or null when it is malformed. */
function keyOf(ref: unknown): string | null {
  if (typeof ref !== 'object' || ref === null) return null;
  const r = ref as Record<string, unknown>;
  switch (r.kind) {
    case 'catalog':
      return 'catalog';
    case 'web_search':
      return SourceId.safeParse(r.engine).success ? `web_search:${r.engine}` : null;
    case 'marketplace':
      return SourceId.safeParse(r.adapterId).success ? `marketplace:${r.adapterId}` : null;
    case 'store': {
      const id = r.storeId;
      const idOk = id === undefined || id === null || Id.safeParse(id).success;
      return Host.safeParse(r.host).success && idOk ? `store:${r.host}` : null;
    }
    default:
      return null;
  }
}

export function startCoverage(): CoverageState {
  return { cut: false, sources: new Map() };
}

/** Feeds one event. A refused event changes nothing; the refusal says why. */
export function feedCoverage(state: CoverageState, event: CoverageEvent): CoverageFeed {
  const type: unknown = (event as { type?: unknown } | null)?.type;
  if (type === 'run_cut') return { ok: true, state: { ...state, cut: true } };
  const key = keyOf((event as { source?: unknown }).source);
  if (key === null || typeof type !== 'string') return refuse('invalid_event', String(type));
  if (state.cut) return refuse('after_cut', `${type} of ${key} after the run was cut`);
  const held = state.sources.get(key);
  const ref = (event as { source: CoverageSourceRef }).source;
  if (held === undefined && type !== 'source_enabled') {
    return refuse('not_enabled', `${type} of ${key}, never enabled`);
  }
  if (held === undefined && state.sources.size >= MAX_SOURCES) {
    return refuse('too_many_sources', `${key} beyond ${MAX_SOURCES}`);
  }
  const reportedId = ref.kind === 'store' ? (ref.storeId ?? null) : null;
  const storeId = held?.storeId ?? reportedId;
  if (reportedId !== null && storeId !== reportedId) {
    return refuse('store_id_conflict', `${key} is store ${storeId}, reported as ${reportedId}`);
  }
  const base: SourceFacts = held ?? {
    ref,
    storeId,
    enabled: true,
    attempted: false,
    completed: false,
    walled: false,
    timedOut: false,
    listings: new Map(),
    hits: new Map(),
  };
  const facts = applyEvent(base, storeId, event, key, state);
  if ('code' in facts) return { ok: false, refusal: facts };
  const sources = new Map(state.sources);
  sources.set(key, facts);
  return { ok: true, state: { cut: false, sources } };
}

/** The facts of one source after an event, or the refusal. */
function applyEvent(
  held: SourceFacts,
  storeId: number | null,
  event: CoverageEvent,
  key: string,
  state: CoverageState,
): SourceFacts | CoverageRefusal {
  const facts = { ...held, storeId };
  const no = (code: CoverageRefusal['code'], detail: string) => ({ code, detail });
  if (event.type === 'source_enabled') return facts;
  if (event.type === 'source_attempted') return { ...facts, attempted: true };
  if (!held.attempted) return no('not_attempted', `${event.type} of ${key}, never attempted`);
  switch (event.type) {
    case 'source_completed':
      return { ...facts, completed: true };
    case 'source_walled':
      return { ...facts, walled: true };
    case 'source_timed_out':
      return { ...facts, timedOut: true };
    case 'listing_unpriced':
    case 'listing_verified': {
      const listingKey: unknown = event.listingKey;
      if (
        typeof listingKey !== 'string' ||
        listingKey === '' ||
        listingKey.length > MAX_KEY_LENGTH
      ) {
        return no('invalid_event', `a listing key of ${key}`);
      }
      for (const [other, s] of state.sources) {
        if (other !== key && s.listings.has(listingKey)) {
          return no('listing_key_conflict', `${listingKey} under ${other} and ${key}`);
        }
      }
      const listings = new Map(held.listings);
      listings.set(
        listingKey,
        event.type === 'listing_verified' || held.listings.get(listingKey) === true,
      );
      return { ...facts, listings };
    }
    case 'hit_dropped': {
      const { hit, reason } = event;
      if (
        event.source.kind !== 'web_search' ||
        !Number.isSafeInteger(hit) ||
        hit < 0 ||
        !CANDIDATE_DROP_REASONS.includes(reason)
      ) {
        return no('invalid_event', `a dropped hit of ${key}`);
      }
      const was = held.hits.get(hit);
      if (was !== undefined && was !== reason) {
        return no('hit_conflict', `hit ${hit} of ${key}: ${was} and ${reason}`);
      }
      const hits = new Map(held.hits);
      hits.set(hit, reason);
      return { ...facts, hits };
    }
    default:
      return no('invalid_event', String((event as { type: unknown }).type));
  }
}

/** The record at this moment: every source once, by kind, then by name. */
export function coverageRecord(state: CoverageState): CoverageRecord {
  const entries = [...state.sources.entries()].sort(([a, x], [b, y]) => {
    const kind = KIND_ORDER.indexOf(x.ref.kind) - KIND_ORDER.indexOf(y.ref.kind);
    return kind !== 0 ? kind : a < b ? -1 : a > b ? 1 : 0;
  });
  return {
    sources: entries.map(([, s]) => {
      const verified = [...s.listings.values()].filter(Boolean).length;
      const accounting = {
        enabled: s.enabled,
        attempted: s.attempted,
        completed: s.completed,
        walled: s.walled,
        // The deadline or a cancel cut every source that had not finished (S§6).
        timedOut: s.attempted && !s.completed && (s.timedOut || state.cut),
        foundUnverified: s.listings.size - verified,
        verified,
      };
      const ref = s.ref;
      if (ref.kind === 'catalog') return { kind: 'catalog', ...accounting };
      if (ref.kind === 'marketplace') {
        return { kind: 'marketplace', adapterId: ref.adapterId, ...accounting };
      }
      if (ref.kind === 'store') {
        return { kind: 'store', host: ref.host, storeId: s.storeId, ...accounting };
      }
      if (s.hits.size === 0) return { kind: 'web_search', engine: ref.engine, ...accounting };
      const droppedHits = Object.fromEntries(CANDIDATE_DROP_REASONS.map((r) => [r, 0])) as {
        [R in CandidateDropReason]: number;
      };
      for (const reason of s.hits.values()) droppedHits[reason] += 1;
      return { kind: 'web_search', engine: ref.engine, ...accounting, droppedHits };
    }),
  };
}

/** Folds a whole log; refused events are returned with their index and leave the state as it was. */
export function buildCoverage(events: readonly CoverageEvent[]): {
  readonly record: CoverageRecord;
  readonly refused: readonly { readonly index: number; readonly refusal: CoverageRefusal }[];
} {
  let state = startCoverage();
  const refused: { index: number; refusal: CoverageRefusal }[] = [];
  events.forEach((event, index) => {
    const fed = feedCoverage(state, event);
    if (fed.ok) state = fed.state;
    else refused.push({ index, refusal: fed.refusal });
  });
  return { record: coverageRecord(state), refused };
}
