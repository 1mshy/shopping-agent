// The one writer of a search's progress log (`search_event`, S§4.2, S§5.6): each event is checked
// against the StreamEvent contract (packages/shared stream.ts, as it stands), numbered from 1 by 1
// per run, and appended in order. A write waits at most 250 ms for the database's lock (`briefly`,
// runs/tx.ts); a write that did not get it is kept in memory, in order, and written later, so a
// locked database neither blocks the event loop for the 5 s busy timeout nor leaves a gap.
// Unit P2-6b serves the SSE and reconnect routes from this log; nothing here serves HTTP.
import { RunStoreBusyError } from '@agentic-dasher/agent';
import { type Database, schema } from '@agentic-dasher/db';
import {
  type CoverageRecord,
  type PatchOp,
  type StreamBlock,
  StreamEvent,
} from '@agentic-dasher/shared';
import { and, asc, desc, eq, gt } from 'drizzle-orm';
import { briefly } from '../runs/tx.ts';
import type { Timers } from '../scheduler/time.ts';
import type { SearchLogRecord } from './types.ts';

type EndStatus = 'completed' | 'cancelled' | 'failed';

interface Pending {
  readonly seq: number;
  readonly event: StreamEvent['event'];
  readonly payload: Record<string, unknown>;
  readonly at: string;
}

const iso = (ms: number) => new Date(Math.floor(ms)).toISOString();
const RETRY_MS = [100, 200, 400, 800, 1_600, 2_000];

export interface EventLog {
  /** Appends a block; returns its id, or null when it does not validate (a bug, logged). */
  block(block: StreamBlock): number | null;
  patch(blockId: number, ops: readonly PatchOp[]): void;
  /**
   * Inside the caller's transaction: writes what is pending and the `end` event. Nothing is
   * appended after it.
   */
  endInside(status: EndStatus, coverage: CoverageRecord): void;
  /** Gives up on what was not written (the run could not end in the database). */
  close(): void;
}

function insert(db: Database, searchRunId: number, profileId: number, e: Pending): void {
  db.orm
    .insert(schema.searchEvent)
    .values({
      searchRunId,
      profileId,
      seq: e.seq,
      event: e.event,
      payload: e.payload,
      createdAt: e.at,
    })
    .run();
}

export function createEventLog(options: {
  readonly db: Database;
  readonly searchRunId: number;
  readonly profileId: number;
  readonly now: () => number;
  readonly timers: Timers;
  readonly log: (record: SearchLogRecord) => void;
}): EventLog {
  const { db, searchRunId, profileId, now, timers, log } = options;
  const pending: Pending[] = [];
  let seq = 0;
  let blockId = 0;
  let ended = false;
  let retry: unknown = null;
  let attempts = 0;

  const writePending = () => {
    for (const e of pending) insert(db, searchRunId, profileId, e);
    pending.length = 0;
  };

  const flush = () => {
    if (pending.length === 0 || retry !== null) return;
    try {
      briefly(db, writePending);
      attempts = 0;
    } catch (error) {
      if (!(error instanceof RunStoreBusyError)) {
        log({
          level: 'error',
          event: 'search_event_write_failed',
          searchRunId,
          error: String(error),
        });
        pending.length = 0;
        return;
      }
      const wait = RETRY_MS[Math.min(attempts, RETRY_MS.length - 1)] as number;
      attempts += 1;
      retry = timers.setTimeout(() => {
        retry = null;
        if (!ended) flush();
      }, wait);
    }
  };

  const append = (event: StreamEvent['event'], payload: Record<string, unknown>): boolean => {
    if (ended) return false;
    const checked = StreamEvent.safeParse({ event, seq: seq + 1, ...payload });
    if (!checked.success) {
      log({ level: 'error', event: 'search_event_invalid', searchRunId, kind: event });
      return false;
    }
    seq += 1;
    pending.push({ seq, event, payload, at: iso(now()) });
    flush();
    return true;
  };

  return {
    block(block) {
      const id = blockId + 1;
      if (!append('block', { blockId: id, block })) return null;
      blockId = id;
      return id;
    },
    patch(id, ops) {
      append('patch', { blockId: id, ops: [...ops] });
    },
    endInside(status, coverage) {
      if (ended) throw new Error('the progress log has ended');
      const end = { event: 'end' as const, seq: seq + 1, status, coverage };
      if (!StreamEvent.safeParse(end).success) throw new Error('the end event does not validate');
      writePending();
      insert(db, searchRunId, profileId, {
        seq: end.seq,
        event: 'end',
        payload: { status, coverage },
        at: iso(now()),
      });
      seq = end.seq;
      ended = true;
      if (retry !== null) timers.clearTimeout(retry);
      retry = null;
    },
    close() {
      ended = true;
      if (retry !== null) timers.clearTimeout(retry);
      retry = null;
      pending.length = 0;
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
  const last = db.orm
    .select({ seq: schema.searchEvent.seq, event: schema.searchEvent.event })
    .from(schema.searchEvent)
    .where(eq(schema.searchEvent.searchRunId, searchRunId))
    .orderBy(desc(schema.searchEvent.seq))
    .limit(1)
    .get();
  if (last?.event === 'end') return;
  insert(db, searchRunId, profileId, {
    seq: (last?.seq ?? 0) + 1,
    event: 'end',
    payload: { status: 'failed', coverage },
    at,
  });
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
