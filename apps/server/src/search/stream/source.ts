// What a stream reads: the run's rows of `search_event` (events.ts, the table's one module; the
// UNIQUE (search_run_id, seq) index is the replay key), and the search service's subscription for
// the notice that rows were written. At open the route also asks whether this process holds the
// run, and when its newest row was stored.
import type { Database } from '@agentic-dasher/db';
import { hasEnd, lastEventAt, readRows } from '../events.ts';
import type { SearchService } from '../types.ts';
import type { StreamSource } from './stream.ts';

export { hasEnd, readRows };

export interface TableSource extends StreamSource {
  /** Whether this process holds the run: running, queued, or its end held for a retry. */
  held(): boolean;
  /** The stored time of the run's newest row, or null when it has none. */
  lastRowAt(): string | null;
}

export function tableSource(db: Database, search: SearchService, searchRunId: number): TableSource {
  return {
    read: (afterSeq, limit) => readRows(db, searchRunId, afterSeq, limit),
    ended: () => hasEnd(db, searchRunId),
    subscribe: (listener) => search.subscribe(searchRunId, listener),
    held() {
      const s = search.subscribe(searchRunId, () => {});
      try {
        return s.live();
      } finally {
        s.unsubscribe();
      }
    },
    lastRowAt: () => lastEventAt(db, searchRunId),
  };
}
