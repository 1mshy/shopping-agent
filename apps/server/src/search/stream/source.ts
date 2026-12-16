// What a stream reads: the run's rows of `search_event` (events.ts, the table's one module; the
// UNIQUE (search_run_id, seq) index is the replay key), and the search service's subscription for
// the notice that rows were written.
import type { Database } from '@agentic-dasher/db';
import { hasEnd, readRows } from '../events.ts';
import type { SearchService } from '../types.ts';
import type { StreamSource } from './stream.ts';

export { hasEnd, readRows };

export function tableSource(
  db: Database,
  search: SearchService,
  searchRunId: number,
): StreamSource {
  return {
    read: (afterSeq, limit) => readRows(db, searchRunId, afterSeq, limit),
    ended: () => hasEnd(db, searchRunId),
    subscribe: (listener) => search.subscribe(searchRunId, listener),
  };
}
