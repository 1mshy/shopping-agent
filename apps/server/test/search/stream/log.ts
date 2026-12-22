// The stream tests' fixture below the service: a run's log written by a real EventLog on a real
// SQLite file, with a hub the stream subscribes to, and the stream opened on the table directly.
import { DEFAULT_PROFILE_ID } from '@agentic-dasher/db';
import type { StreamBlock } from '@agentic-dasher/shared';
import { briefly } from '../../../src/runs/tx.ts';
import { createEventLog, type EventLog } from '../../../src/search/events.ts';
import { saveRun } from '../../../src/search/store.ts';
import { hasEnd, readRows } from '../../../src/search/stream/source.ts';
import {
  openStream,
  type StreamLimits,
  type StreamSource,
} from '../../../src/search/stream/stream.ts';
import type { StreamSignal } from '../../../src/search/types.ts';
import { CA, T0, type World } from '../harness.ts';
import { SseReader } from './sse.ts';

/** The table's events as the stream must send them. */
export function table(w: World, id: number) {
  return w.events(id).map(({ event, seq, ...data }) => ({ id: seq, event, data }));
}
export function received(reader: SseReader) {
  return reader.messages().map(({ id, event, data }) => ({ id, event, data }));
}

export const storeRead = (i: number): StreamBlock => ({
  type: 'store_read',
  state: 'reading',
  host: 'a.example.ca',
  storeId: null,
  url: `https://a.example.ca/products/${i}`,
  observationId: null,
  price: null,
  wallVendor: null,
});

/** A run's log written by a real EventLog, with a hub the stream subscribes to. */
export class Log {
  readonly listeners = new Set<(signal: StreamSignal) => void>();
  readonly id: number;
  readonly log: EventLog;
  /** Rows the stream took from the table, in total. */
  rowsRead = 0;
  /** Called after each read of the table, with what it returned. */
  afterRead: ((rows: readonly unknown[]) => void) | null = null;

  readonly w: World;

  constructor(w: World) {
    this.w = w;
    this.id = saveRun(w.db, {
      profileId: DEFAULT_PROFILE_ID,
      input: 'Widget Pro',
      market: CA,
      status: 'running',
      deadlineMs: 40_000,
      at: T0,
      origin: 'user',
    });
    this.log = createEventLog({
      db: w.db,
      searchRunId: this.id,
      profileId: DEFAULT_PROFILE_ID,
      now: w.clock.now,
      timers: w.timers,
      log: () => {},
      onWritten: () => {
        for (const l of [...this.listeners]) l('written');
      },
    });
  }

  source(): StreamSource {
    return {
      read: (after, limit) => {
        const rows = readRows(this.w.db, this.id, after, limit);
        this.rowsRead += rows.length;
        this.afterRead?.(rows);
        return rows;
      },
      ended: () => hasEnd(this.w.db, this.id),
      subscribe: (listener) => {
        this.listeners.add(listener);
        return {
          live: () => true,
          unsubscribe: () => {
            this.listeners.delete(listener);
          },
        };
      },
    };
  }

  blocks(n: number, from = 0): void {
    for (let i = 0; i < n; i++) this.log.block(storeRead(from + i));
  }

  end(): void {
    briefly(this.w.db, () => this.log.endInside('completed', { sources: [] }));
    this.log.ended();
  }

  open(afterSeq = 0, limits: Partial<StreamLimits> = {}): SseReader {
    return new SseReader(
      openStream(this.source(), {
        timers: this.w.timers,
        monotonic: this.w.clock.now,
        afterSeq,
        limits,
      }),
    );
  }
}
