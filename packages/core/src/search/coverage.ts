// The coverage record of a search (S§2 invariant 8, S§4.2 `search_run.coverage_json`), folded
// from the pipeline's events one at a time. What is recorded is a set of facts, so any order of
// the same events that respects causality gives the same record, and the record of any prefix is
// valid.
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
 * before anything else is reported of it; `run_cut` is last. By the deadline, every attempted source
 * that has not completed then counts as timed out. By a cancel none does: the pipeline says before it
 * which sources had something under way (`source_stopped`), and the others ended as they had (P2-W3b).
 * Events after the cut are refused, so the pipeline feeds a read's result before it cuts the run.
 *
 * A listing is reported, by its listing key (S§5.3), under each source that found or read it: a
 * Catalog lead later verified at its shop is unpriced under the Catalog and verified under the
 * store. Within a source a key counts once, at its best state there (verified over unpriced). The
 * record has no run-level totals: per-source counts are what the UI shows, and summing them over
 * sources can count one listing twice. A dropped hit is reported under the engine that returned
 * it, by the pipeline's index for that hit.
 */
export type CoverageEvent =
  | {
      readonly type:
        | 'source_enabled'
        | 'source_attempted'
        | 'source_completed'
        | 'source_walled'
        | 'source_timed_out'
        | 'source_stopped';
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
  | { readonly type: 'run_cut'; readonly by?: 'cancel' };

export const COVERAGE_REFUSALS = [
  'not_a_state', // A state this fold did not return (a copy, a spread, a JSON round trip).
  'invalid_event', // Not an event of this shape, or an id, host or key outside its form.
  'not_enabled', // Attempted before it was enabled.
  'not_attempted', // A result of a source never attempted.
  'store_id_conflict', // One host reported with two store ids.
  'hit_conflict', // One hit dropped for two reasons.
  'too_many_sources', // Beyond the record's 500 sources.
  'after_cut', // An event after `run_cut`.
] as const;
export type CoverageRefusal = {
  readonly code: (typeof COVERAGE_REFUSALS)[number];
  readonly detail: string;
};

/**
 * A moment of the fold: immutable as a caller sees it, so every state returned keeps its record.
 * Behind it, the states of one line of feeding share a journal in which every fact is stamped
 * with the version that added it; a state reads the facts stamped at or before its own version.
 * Feeding the latest state of a journal appends in place (O(1) per event); feeding an older one
 * first copies the facts it can see into a new journal (O(facts)), so its later states never
 * disturb the others.
 */
export interface CoverageState {
  readonly version: number;
}

export type CoverageFeed =
  | { readonly ok: true; readonly state: CoverageState }
  | { readonly ok: false; readonly refusal: CoverageRefusal };

const NEVER = Number.POSITIVE_INFINITY;
const MAX_SOURCES = 500;
const MAX_KEY_LENGTH = 4096;
const KIND_ORDER = ['catalog', 'web_search', 'store', 'marketplace'] as const;
const SOURCE_EVENTS = new Set([
  'source_enabled',
  'source_attempted',
  'source_completed',
  'source_walled',
  'source_timed_out',
  'source_stopped',
  'listing_unpriced',
  'listing_verified',
  'hit_dropped',
]);

/** One source's facts, each stamped with the version that set it (NEVER: not set). */
interface SourceEntry {
  readonly ref: CoverageSourceRef;
  readonly enabledAt: number;
  storeId: number | null;
  storeIdAt: number;
  attemptedAt: number;
  completedAt: number;
  walledAt: number;
  timedOutAt: number;
  stoppedAt: number;
  /** Counts at the journal's head version. */
  found: number;
  verified: number;
  readonly drops: Record<CandidateDropReason, number>;
}

interface Journal {
  head: number;
  cutAt: number;
  /** What cut it, once `cutAt` is set. */
  cutBy: 'deadline' | 'cancel';
  readonly sources: Map<string, SourceEntry>;
  /** `<source key>\n<listing key>` → when found and when verified. */
  readonly listings: Map<string, { readonly at: number; verifiedAt: number }>;
  /** `<source key>\n<hit>` → when and why it was dropped. */
  readonly hits: Map<string, { readonly at: number; readonly reason: CandidateDropReason }>;
}

const journals = new WeakMap<CoverageState, Journal>();

function stateOf(journal: Journal): CoverageState {
  const state = Object.freeze({ version: journal.head });
  journals.set(state, journal);
  return state;
}

function refuse(code: CoverageRefusal['code'], detail: string): CoverageFeed {
  return { ok: false, refusal: { code, detail } };
}

const noDrops = () =>
  Object.fromEntries(CANDIDATE_DROP_REASONS.map((r) => [r, 0])) as Record<
    CandidateDropReason,
    number
  >;

/** The source's key (as the shared schema keys it) and a copy of its name, or null. */
function readRef(
  ref: unknown,
): { key: string; ref: CoverageSourceRef; storeId: number | null } | null {
  if (typeof ref !== 'object' || ref === null) return null;
  const r = ref as Record<string, unknown>;
  if (r.kind === 'catalog') return { key: 'catalog', ref: { kind: 'catalog' }, storeId: null };
  if (r.kind === 'web_search' && SourceId.safeParse(r.engine).success) {
    const engine = r.engine as string;
    return { key: `web_search:${engine}`, ref: { kind: 'web_search', engine }, storeId: null };
  }
  if (r.kind === 'marketplace' && SourceId.safeParse(r.adapterId).success) {
    const adapterId = r.adapterId as string;
    return {
      key: `marketplace:${adapterId}`,
      ref: { kind: 'marketplace', adapterId },
      storeId: null,
    };
  }
  if (r.kind === 'store' && Host.safeParse(r.host).success) {
    const id = r.storeId ?? null;
    if (id !== null && !Id.safeParse(id).success) return null;
    const host = r.host as string;
    return { key: `store:${host}`, ref: { kind: 'store', host }, storeId: id as number | null };
  }
  return null;
}

export function startCoverage(): CoverageState {
  return stateOf({
    head: 0,
    cutAt: NEVER,
    cutBy: 'deadline',
    sources: new Map(),
    listings: new Map(),
    hits: new Map(),
  });
}

/** A new journal holding what `version` of `j` can see, with that version as its head. */
function fork(j: Journal, version: number): Journal {
  const seen = (at: number) => (at <= version ? at : NEVER);
  const sources = new Map<string, SourceEntry>();
  for (const [key, s] of j.sources) {
    if (s.enabledAt > version) continue;
    const storeVisible = s.storeIdAt <= version;
    sources.set(key, {
      ...s,
      storeId: storeVisible ? s.storeId : null,
      storeIdAt: storeVisible ? s.storeIdAt : NEVER,
      attemptedAt: seen(s.attemptedAt),
      completedAt: seen(s.completedAt),
      walledAt: seen(s.walledAt),
      timedOutAt: seen(s.timedOutAt),
      stoppedAt: seen(s.stoppedAt),
      found: 0,
      verified: 0,
      drops: noDrops(),
    });
  }
  const listings = new Map<string, { readonly at: number; verifiedAt: number }>();
  for (const [key, l] of j.listings) {
    if (l.at > version) continue;
    const entry = { at: l.at, verifiedAt: seen(l.verifiedAt) };
    listings.set(key, entry);
    const s = sources.get(key.slice(0, key.indexOf('\n'))) as SourceEntry;
    s.found += 1;
    if (entry.verifiedAt !== NEVER) s.verified += 1;
  }
  const hits = new Map<string, { readonly at: number; readonly reason: CandidateDropReason }>();
  for (const [key, h] of j.hits) {
    if (h.at > version) continue;
    hits.set(key, h);
    (sources.get(key.slice(0, key.indexOf('\n'))) as SourceEntry).drops[h.reason] += 1;
  }
  return { head: version, cutAt: seen(j.cutAt), cutBy: j.cutBy, sources, listings, hits };
}

/** Feeds one event. A refused event changes nothing; the refusal says why. Never throws. */
export function feedCoverage(state: CoverageState, event: CoverageEvent): CoverageFeed {
  const held = journals.get(state);
  if (held === undefined) return refuse('not_a_state', 'not a state this fold returned');
  const type: unknown = typeof event === 'object' && event !== null ? event.type : undefined;
  if (type === 'run_cut') {
    if (held.cutAt <= state.version) return { ok: true, state };
    const j = held.head === state.version ? held : fork(held, state.version);
    j.head += 1;
    j.cutAt = j.head;
    j.cutBy = (event as { readonly by?: unknown }).by === 'cancel' ? 'cancel' : 'deadline';
    return { ok: true, state: stateOf(j) };
  }
  if (typeof type !== 'string' || !SOURCE_EVENTS.has(type)) {
    return refuse('invalid_event', `not an event: ${String(type)}`);
  }
  const e = event as Exclude<CoverageEvent, { readonly type: 'run_cut' }>;
  const named = readRef(e.source);
  if (named === null) return refuse('invalid_event', `${type} of a malformed source`);
  const { key } = named;
  if (held.cutAt <= state.version) return refuse('after_cut', `${type} of ${key} after the cut`);
  // Every check below reads what this state can see; nothing is written until they all pass.
  const visible = (at: number) => at <= state.version;
  const found = held.sources.get(key);
  const s = found !== undefined && visible(found.enabledAt) ? found : undefined;
  if (s === undefined && type !== 'source_enabled') {
    return refuse('not_enabled', `${type} of ${key}, never enabled`);
  }
  if (s === undefined) {
    let count = 0;
    for (const x of held.sources.values()) if (visible(x.enabledAt)) count += 1;
    if (count >= MAX_SOURCES) return refuse('too_many_sources', `${key} beyond ${MAX_SOURCES}`);
  }
  const storeId = s !== undefined && visible(s.storeIdAt) ? s.storeId : null;
  if (named.storeId !== null && storeId !== null && storeId !== named.storeId) {
    return refuse('store_id_conflict', `${key} is store ${storeId}, reported as ${named.storeId}`);
  }
  if (s !== undefined && type !== 'source_enabled' && type !== 'source_attempted') {
    if (!visible(s.attemptedAt)) return refuse('not_attempted', `${type} of ${key}`);
  }
  let entryKey = '';
  if (e.type === 'listing_unpriced' || e.type === 'listing_verified') {
    const listingKey: unknown = e.listingKey;
    if (typeof listingKey !== 'string' || listingKey === '' || listingKey.length > MAX_KEY_LENGTH) {
      return refuse('invalid_event', `a listing key of ${key}`);
    }
    entryKey = `${key}\n${listingKey}`;
  }
  if (e.type === 'hit_dropped') {
    const { hit, reason } = e;
    if (
      named.ref.kind !== 'web_search' ||
      !Number.isSafeInteger(hit) ||
      hit < 0 ||
      !CANDIDATE_DROP_REASONS.includes(reason)
    ) {
      return refuse('invalid_event', `a dropped hit of ${key}`);
    }
    entryKey = `${key}\n${hit}`;
    const was = held.hits.get(entryKey);
    if (was !== undefined && visible(was.at) && was.reason !== reason) {
      return refuse('hit_conflict', `hit ${hit} of ${key}: ${was.reason} and ${reason}`);
    }
  }

  const j = held.head === state.version ? held : fork(held, state.version);
  const v = j.head + 1;
  j.head = v;
  let entry = j.sources.get(key);
  if (entry === undefined) {
    entry = {
      ref: named.ref,
      enabledAt: v,
      storeId: null,
      storeIdAt: NEVER,
      attemptedAt: NEVER,
      completedAt: NEVER,
      walledAt: NEVER,
      timedOutAt: NEVER,
      stoppedAt: NEVER,
      found: 0,
      verified: 0,
      drops: noDrops(),
    };
    j.sources.set(key, entry);
  }
  if (named.storeId !== null && entry.storeIdAt === NEVER) {
    entry.storeId = named.storeId;
    entry.storeIdAt = v;
  }
  const stamp = (at: number) => (at === NEVER ? v : at);
  if (e.type === 'source_attempted') entry.attemptedAt = stamp(entry.attemptedAt);
  if (e.type === 'source_completed') entry.completedAt = stamp(entry.completedAt);
  if (e.type === 'source_walled') entry.walledAt = stamp(entry.walledAt);
  if (e.type === 'source_timed_out') entry.timedOutAt = stamp(entry.timedOutAt);
  if (e.type === 'source_stopped') entry.stoppedAt = stamp(entry.stoppedAt);
  if (e.type === 'listing_unpriced' || e.type === 'listing_verified') {
    const verified = e.type === 'listing_verified';
    const listing = j.listings.get(entryKey);
    if (listing === undefined) {
      j.listings.set(entryKey, { at: v, verifiedAt: verified ? v : NEVER });
      entry.found += 1;
      if (verified) entry.verified += 1;
    } else if (verified && listing.verifiedAt === NEVER) {
      listing.verifiedAt = v;
      entry.verified += 1;
    }
  }
  if (e.type === 'hit_dropped' && !j.hits.has(entryKey)) {
    j.hits.set(entryKey, { at: v, reason: e.reason });
    entry.drops[e.reason] += 1;
  }
  return { ok: true, state: stateOf(j) };
}

/**
 * The record at this moment: every source once, by kind, then by name. Throws a TypeError, the
 * only throw of this module, for a state this fold did not return (a copy, a spread, a JSON
 * round trip): it has no facts behind it, and an empty record saved in its place would erase
 * the run's coverage. That is a programming error, not an input to refuse.
 */
export function coverageRecord(state: CoverageState): CoverageRecord {
  const held = journals.get(state);
  if (held === undefined) {
    throw new TypeError('coverageRecord: not a state this fold returned (a copy loses its facts)');
  }
  // The head's running counts are its own; an older state reads a copy of what it saw.
  const j = held.head === state.version ? held : fork(held, state.version);
  const outOfTime = j.cutAt !== NEVER && j.cutBy === 'deadline';
  const entries = [...j.sources.entries()].sort(([a, x], [b, y]) => {
    const kind = KIND_ORDER.indexOf(x.ref.kind) - KIND_ORDER.indexOf(y.ref.kind);
    return kind !== 0 ? kind : a < b ? -1 : a > b ? 1 : 0;
  });
  return {
    sources: entries.map(([, s]) => {
      const attempted = s.attemptedAt !== NEVER;
      const completed = s.completedAt !== NEVER;
      const accounting = {
        enabled: true,
        attempted,
        completed,
        walled: s.walledAt !== NEVER,
        // The deadline cut every source that had not finished (S§6).
        timedOut: attempted && !completed && (s.timedOutAt !== NEVER || outOfTime),
        ...(attempted && !completed && s.stoppedAt !== NEVER ? { stopped: true as const } : {}),
        foundUnverified: s.found - s.verified,
        verified: s.verified,
      };
      const ref = s.ref;
      if (ref.kind === 'catalog') return { kind: 'catalog', ...accounting };
      if (ref.kind === 'marketplace') {
        return { kind: 'marketplace', adapterId: ref.adapterId, ...accounting };
      }
      if (ref.kind === 'store') {
        return { kind: 'store', host: ref.host, storeId: s.storeId, ...accounting };
      }
      const dropped = Object.values(s.drops).some((n) => n > 0);
      return dropped
        ? { kind: 'web_search', engine: ref.engine, ...accounting, droppedHits: { ...s.drops } }
        : { kind: 'web_search', engine: ref.engine, ...accounting };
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
