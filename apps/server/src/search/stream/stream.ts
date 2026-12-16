// One SSE connection to a run's progress log (S§5.6 "Progress stream"). Each `search_event` row
// is one message: `id:` its seq, `event:` its kind, `data:` its stored payload as one line of JSON.
// The stream serves only what the table holds, in seq order, from a cursor (the client's last id),
// so a reconnect always agrees with the first delivery; it sends `end` and closes.
//
// Hand-over from replay to live: the stream subscribes before its first read, and every read is by
// cursor, so a row written at any moment is read once: a notice that arrives while the stream reads
// marks it dirty and it reads again before it waits. A run that no live process writes (`live()`
// false) is polled every `pollMs`; the heartbeat also re-reads, as a safety net.
//
// Pace: a ReadableStream whose queue is counted in bytes; the table is read (a page at a time) only
// when the queue is under `paceBytes`, so a slow client costs a cursor, not a buffer: at most the
// pace plus one page is ever queued. A client that takes nothing for `stallMs` while the queue is
// full is closed with a comment saying to reconnect (it resumes by id). The heartbeat comment is
// sent only into an empty queue. Closing, a client going away, or `stop` release the subscription
// and the timers, and nothing else: a run never depends on a connection.
import type { Timers } from '../../scheduler/time.ts';
import type { StreamSignal, StreamSubscription } from '../types.ts';

export interface EventRow {
  readonly seq: number;
  readonly event: 'block' | 'patch' | 'end';
  readonly payload: Record<string, unknown>;
}

export interface StreamSource {
  /** The run's rows after `afterSeq`, in seq order, at most `limit`: what the table holds. */
  read(afterSeq: number, limit: number): readonly EventRow[];
  /** Whether the table holds the run's `end`. */
  ended(): boolean;
  subscribe(listener: (signal: StreamSignal) => void): StreamSubscription;
}

export interface StreamLimits {
  readonly heartbeatMs: number;
  readonly pollMs: number;
  readonly stallMs: number;
  readonly paceBytes: number;
  readonly pageRows: number;
  readonly retryMs: number;
}

export const STREAM_LIMITS: StreamLimits = {
  heartbeatMs: 15_000,
  pollMs: 1_000,
  stallMs: 60_000,
  paceBytes: 64 * 1024,
  pageRows: 100,
  retryMs: 3_000,
};

const RESUME = 'reconnect with Last-Event-ID to resume';

/**
 * One message. JSON.stringify writes no raw line break (U+000A and U+000D inside a string are
 * escaped, and with no indent it writes no white space), so the payload, page text included, is
 * one `data:` line and cannot end the message or forge a field.
 */
export function frame(row: EventRow): string {
  return `id: ${row.seq}\nevent: ${row.event}\ndata: ${JSON.stringify(row.payload)}\n\n`;
}

export function openStream(
  source: StreamSource,
  options: {
    readonly timers: Timers;
    readonly now: () => number;
    readonly afterSeq: number;
    readonly limits?: Partial<StreamLimits>;
    readonly onClose?: () => void;
  },
): ReadableStream<Uint8Array> {
  const { timers, now } = options;
  const limits = { ...STREAM_LIMITS, ...options.limits };
  const encoder = new TextEncoder();
  let cursor = options.afterSeq;
  let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
  let closed = false;
  let dirty = true;
  let wake: (() => void) | null = null;
  let heartbeat: unknown = null;
  let poll: unknown = null;
  /** Since when the queue has been full with the client taking nothing (seen at a heartbeat). */
  let fullSince: number | null = null;

  const send = (text: string) => controller?.enqueue(encoder.encode(text));
  const room = () => controller?.desiredSize ?? 0;
  const notice = () => {
    dirty = true;
    const w = wake;
    wake = null;
    w?.();
  };

  const release = () => {
    if (closed) return;
    closed = true;
    subscription.unsubscribe();
    if (heartbeat !== null) timers.clearTimeout(heartbeat);
    if (poll !== null) timers.clearTimeout(poll);
    heartbeat = poll = null;
    wake?.();
    wake = null;
    options.onClose?.();
  };
  const close = (comment?: string) => {
    if (closed) return;
    if (comment !== undefined) send(`: ${comment}\n\n`);
    controller?.close();
    release();
  };

  /** One page from the cursor: `sent`, `idle` (nothing more yet) or `ended`. */
  const readPage = (): 'sent' | 'idle' | 'ended' => {
    dirty = false;
    const rows = source.read(cursor, limits.pageRows);
    for (const row of rows) {
      send(frame(row));
      cursor = row.seq;
      if (row.event === 'end') return 'ended';
    }
    if (rows.length > 0) return 'sent';
    return source.ended() ? 'ended' : 'idle';
  };

  const beat = () => {
    heartbeat = timers.setTimeout(() => {
      if (closed) return;
      if (room() > 0) fullSince = null;
      else if (fullSince === null) fullSince = now();
      else if (now() - fullSince >= limits.stallMs) {
        close(`the client is not reading; ${RESUME}`);
        return;
      }
      // Only into an empty queue: a heartbeat never adds to what a slow client has not taken.
      if (room() >= limits.paceBytes) send(': keep-alive\n\n');
      notice();
      beat();
    }, limits.heartbeatMs);
  };

  const subscription = source.subscribe((signal) => {
    if (signal === 'written') {
      notice();
      return;
    }
    if (closed) return;
    // Shutdown: what the table holds now, as the pace allows, then a comment to come back.
    try {
      let read: ReturnType<typeof readPage> = 'sent';
      while (read === 'sent' && room() > 0) read = readPage();
      close(read === 'ended' ? undefined : `the server is stopping; ${RESUME}`);
    } catch {
      close(`the stream stopped; ${RESUME}`);
    }
  });

  return new ReadableStream<Uint8Array>(
    {
      start(c) {
        controller = c;
        send(`retry: ${limits.retryMs}\n\n`);
        beat();
      },
      async pull() {
        fullSince = null;
        while (!closed) {
          try {
            const read = readPage();
            if (read === 'ended') return close();
            if (read === 'sent') return;
            if (dirty) continue;
          } catch {
            return close(`the stream stopped; ${RESUME}`);
          }
          if (!subscription.live() && poll === null) {
            poll = timers.setTimeout(() => {
              poll = null;
              notice();
            }, limits.pollMs);
          }
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
        }
      },
      cancel() {
        release();
      },
    },
    { highWaterMark: limits.paceBytes, size: (chunk) => chunk.byteLength },
  );
}
