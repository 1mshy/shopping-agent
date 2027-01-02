// The one writer of a search's progress log (`search_event`, S§4.2, S§5.6): each event is checked
// against the StreamEvent contract (packages/shared stream.ts, as it stands) and appended in order,
// numbered when it is written from what the database holds for the run (its last seq + 1), never
// from a count kept in memory, so the log never forms a gap. This module's own writes wait at most
// 250 ms for the database's lock (`briefly`, runs/tx.ts).
//
// A write that fails, for a locked database or any other reason, keeps its events in memory, in
// order, and is tried again on a back-off (RETRY_MS) until it succeeds or the run ends. The backlog
// is bounded (MAX_PENDING_EVENTS events, MAX_PENDING_BYTES of payload): beyond it the oldest
// unwritten events are dropped (with the patches of a dropped block, which would name a block the
// log does not hold), and what follows is numbered after what the database holds. The run's end is
// written with what is pending, or alone when that cannot be written (store.ts `finishRun`).
// Unit P2-6b serves the SSE and reconnect routes from this log's table; nothing here serves HTTP.
// `onWritten` is called after each write that committed (and after the `end`), so a stream learns
// that the table holds more without polling.
import { type Database, schema } from '@agentic-dasher/db';
import {
  CoverageRecord,
  type PatchOp,
  type StreamBlock,
  StreamEvent,
} from '@agentic-dasher/shared';
import { and, asc, desc, eq, gt, sql } from 'drizzle-orm';
import { briefly } from '../runs/tx.ts';
import type { Timers } from '../scheduler/time.ts';
import { errorName } from './log.ts';
import type { SearchLogRecord } from './types.ts';

type EndStatus = 'completed' | 'cancelled' | 'failed';

interface Pending {
  readonly event: 'block' | 'patch';
  /** The block it adds or patches. */
  readonly blockId: number;
  readonly payload: Record<string, unknown>;
  readonly at: string;
  /** The payload's size as stored (UTF-8 JSON). */
  readonly bytes: number;
}

const iso = (ms: number) => new Date(Math.floor(ms)).toISOString();
const RETRY_MS = [100, 200, 400, 800, 1_600, 2_000];
/** The backlog of unwritten events: at most this many, and at most this much payload. */
export const MAX_PENDING_EVENTS = 1_000;
export const MAX_PENDING_BYTES = 8 * 1024 * 1024;

export interface EventLog {
  /** Appends a block; returns its id, or null when it does not validate (a bug, logged). */
  block(block: StreamBlock): number | null;
  patch(blockId: number, ops: readonly PatchOp[]): void;
  /**
   * Inside the caller's transaction: writes what is pending and the `end` event, or with `alone`
   * the `end` alone (the pending events are given up). Changes nothing in memory: the caller says
   * `ended` once its transaction has committed.
   */
  endInside(
    status: EndStatus,
    coverage: CoverageRecord,
    options?: { readonly alone?: boolean },
  ): void;
  /** The `end` is written: nothing is appended after it, and what was pending is done with. */
  ended(options?: { readonly alone?: boolean }): void;
  /** Gives up on what was not written (the run could not end in the database). */
  close(): void;
}

function insert(
  db: Database,
  searchRunId: number,
  profileId: number,
  e: { seq: number; event: StreamEvent['event']; payload: unknown; at: string },
): void {
  db.orm
    .insert(schema.searchEvent)
    .values({
      searchRunId,
      profileId,
      seq: e.seq,
      event: e.event,
      payload: e.payload as Record<string, unknown>,
      createdAt: e.at,
    })
    .run();
}

/** The last event the database holds for the run (its seq, and whether it is the `end`). */
function lastHeld(db: Database, searchRunId: number): { seq: number; end: boolean } {
  const last = db.orm
    .select({ seq: schema.searchEvent.seq, event: schema.searchEvent.event })
    .from(schema.searchEvent)
    .where(eq(schema.searchEvent.searchRunId, searchRunId))
    .orderBy(desc(schema.searchEvent.seq))
    .limit(1)
    .get();
  return { seq: last?.seq ?? 0, end: last?.event === 'end' };
}

export function createEventLog(options: {
  readonly db: Database;
  readonly searchRunId: number;
  readonly profileId: number;
  readonly now: () => number;
  readonly timers: Timers;
  readonly log: (record: SearchLogRecord) => void;
  readonly onWritten?: () => void;
}): EventLog {
  const { db, searchRunId, profileId, now, timers, log } = options;
  const written = options.onWritten ?? (() => {});
  let pending: Pending[] = [];
  let pendingBytes = 0;
  const droppedBlocks = new Set<number>();
  let droppedSinceWrite = 0;
  let blockId = 0;
  let ended = false;
  let retry: unknown = null;
  let attempts = 0;

  /** Inside a transaction: the first `count` pending events, numbered after what is held. */
  const writeFirst = (count: number) => {
    const held = lastHeld(db, searchRunId);
    if (held.end) throw new Error('the progress log has ended');
    for (let i = 0; i < count; i++) {
      const e = pending[i] as Pending;
      insert(db, searchRunId, profileId, {
        seq: held.seq + 1 + i,
        event: e.event,
        payload: e.payload,
        at: e.at,
      });
    }
    return held.seq + count;
  };

  const forget = (count: number) => {
    for (const e of pending.splice(0, count)) pendingBytes -= e.bytes;
  };

  const flush = () => {
    if (ended || pending.length === 0 || retry !== null) return;
    const count = pending.length;
    try {
      briefly(db, () => writeFirst(count));
      forget(count);
      attempts = 0;
      written();
      if (droppedSinceWrite > 0) {
        log({
          level: 'warn',
          event: 'search_events_dropped',
          searchRunId,
          dropped: droppedSinceWrite,
        });
        droppedSinceWrite = 0;
      }
    } catch (error) {
      // Kept, in order, and tried again, whatever the error: the busy error and any other alike.
      if (attempts === 0) {
        log({
          level: 'warn',
          event: 'search_event_write_failed',
          searchRunId,
          error: errorName(error),
          pending: pending.length,
        });
      }
      const wait = RETRY_MS[Math.min(attempts, RETRY_MS.length - 1)] as number;
      attempts += 1;
      retry = timers.setTimeout(() => {
        retry = null;
        flush();
      }, wait);
    }
  };

  /** Drops the oldest unwritten events while the backlog is over its bounds. */
  const bound = () => {
    while (
      pending.length > 0 &&
      (pending.length > MAX_PENDING_EVENTS || pendingBytes > MAX_PENDING_BYTES)
    ) {
      const gone = pending.shift() as Pending;
      pendingBytes -= gone.bytes;
      droppedSinceWrite += 1;
      if (gone.event === 'block') {
        droppedBlocks.add(gone.blockId);
        const kept = pending.filter((e) => !(e.event === 'patch' && e.blockId === gone.blockId));
        for (const e of pending) if (!kept.includes(e)) pendingBytes -= e.bytes;
        droppedSinceWrite += pending.length - kept.length;
        pending = kept;
      }
    }
  };

  const append = (
    event: 'block' | 'patch',
    id: number,
    payload: Record<string, unknown>,
  ): boolean => {
    if (ended) return false;
    const checked = StreamEvent.safeParse({ event, seq: 1, ...payload });
    if (!checked.success) {
      log({ level: 'error', event: 'search_event_invalid', searchRunId, kind: event });
      return false;
    }
    const bytes = Buffer.byteLength(JSON.stringify(payload));
    pending.push({ event, blockId: id, payload, at: iso(now()), bytes });
    pendingBytes += bytes;
    bound();
    flush();
    return true;
  };

  const stop = () => {
    ended = true;
    if (retry !== null) timers.clearTimeout(retry);
    retry = null;
    pending = [];
    pendingBytes = 0;
  };

  return {
    block(block) {
      const id = blockId + 1;
      if (!append('block', id, { blockId: id, block })) return null;
      blockId = id;
      return id;
    },
    patch(id, ops) {
      // A block dropped from the backlog is not in the log: a patch of it would name nothing.
      if (droppedBlocks.has(id)) return;
      append('patch', id, { blockId: id, ops: [...ops] });
    },
    endInside(status, coverage, endOptions) {
      if (ended) throw new Error('the progress log has ended');
      const end = { event: 'end' as const, seq: 1, status, coverage };
      if (!StreamEvent.safeParse(end).success) throw new Error('the end event does not validate');
      const seq = endOptions?.alone
        ? (() => {
            const held = lastHeld(db, searchRunId);
            if (held.end) throw new Error('the progress log has ended');
            return held.seq;
          })()
        : writeFirst(pending.length);
      insert(db, searchRunId, profileId, {
        seq: seq + 1,
        event: 'end',
        payload: { status, coverage },
        at: iso(now()),
      });
    },
    ended(endOptions) {
      if (endOptions?.alone && pending.length > 0) {
        log({
          level: 'warn',
          event: 'search_events_given_up',
          searchRunId,
          dropped: pending.length,
        });
      }
      stop();
      written();
    },
    close() {
      stop();
    },
  };
}

/**
 * Inside the caller's transaction: the `end` of a run whose process died, after whatever events it
 * wrote (S§4.2: `end` is last).
 */
export function endAbandoned(
  db: Database,
  searchRunId: number,
  profileId: number,
  coverage: CoverageRecord,
  at: string,
): void {
  const last = lastHeld(db, searchRunId);
  if (last.end) return;
  insert(db, searchRunId, profileId, {
    seq: last.seq + 1,
    event: 'end',
    payload: { status: 'failed', coverage },
    at,
  });
}

/**
 * The coverage record the run's log holds (its `coverage` block), or null when it has none. A log
 * that cannot be read (a damaged row) has none: it must not stop the end of the run.
 */
export function loggedCoverage(db: Database, searchRunId: number): CoverageRecord | null {
  const e = schema.searchEvent;
  const isCoverage = sql`json_extract(${e.payload}, '$.block.type') = 'coverage'`;
  try {
    const last = db.orm
      .select({ payload: e.payload })
      .from(e)
      .where(and(eq(e.searchRunId, searchRunId), eq(e.event, 'block'), isCoverage))
      .orderBy(desc(e.seq))
      .limit(1)
      .get();
    const block = last?.payload.block as { readonly coverage?: unknown } | undefined;
    return CoverageRecord.safeParse(block?.coverage).data ?? null;
  } catch {
    return null;
  }
}

/** P2-6b's stream: at most `limit` of a run's rows after `afterSeq`, in seq order, as stored. */
export function readRows(db: Database, searchRunId: number, afterSeq: number, limit: number) {
  const e = schema.searchEvent;
  return db.orm
    .select({ seq: e.seq, event: e.event, payload: e.payload })
    .from(e)
    .where(and(eq(e.searchRunId, searchRunId), gt(e.seq, afterSeq)))
    .orderBy(asc(e.seq))
    .limit(limit)
    .all();
}

/** The stored time of the run's newest event, or null when it has none (read only). */
export function lastEventAt(db: Database, searchRunId: number): string | null {
  const e = schema.searchEvent;
  const last = db.orm
    .select({ at: e.createdAt })
    .from(e)
    .where(eq(e.searchRunId, searchRunId))
    .orderBy(desc(e.seq))
    .limit(1)
    .get();
  return last?.at ?? null;
}

/** Whether the table holds the run's `end`. */
export function hasEnd(db: Database, searchRunId: number): boolean {
  return lastHeld(db, searchRunId).end;
}

/** A run's events after `afterSeq`, in order, as StreamEvents. */
export function readEvents(db: Database, searchRunId: number, afterSeq = 0): StreamEvent[] {
  const e = schema.searchEvent;
  return db.orm
    .select()
    .from(e)
    .where(and(eq(e.searchRunId, searchRunId), gt(e.seq, afterSeq)))
    .orderBy(asc(e.seq))
    .all()
    .map((row) => ({ event: row.event, seq: row.seq, ...row.payload }) as StreamEvent);
}
