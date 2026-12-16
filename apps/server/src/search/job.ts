// The web-search cache's housekeeping (S§4.4 `search_query_cache`, S§5.3: a 24 h cache): an hourly
// job deletes the entries 24 hours old or older. The delete waits at most 250 ms for the lock, so
// a locked database skips a pass instead of blocking the event loop; the next hour tries again.
import { RunStoreBusyError } from '@agentic-dasher/agent';
import type { Database } from '@agentic-dasher/db';
import { purgeSearchCache } from '@agentic-dasher/sources';
import { briefly } from '../runs/tx.ts';
import type { JobDefinition } from '../scheduler/index.ts';

export const SEARCH_CACHE_PURGE_JOB_NAME = 'search-cache-purge';

export function searchCachePurgeJob(options: {
  readonly db: Database;
  readonly now: () => number;
  /** croner syntax, UTC. Hourly at minute 17 by default. */
  readonly cron?: string;
}): JobDefinition {
  const { db, now, cron = '17 * * * *' } = options;
  return {
    name: SEARCH_CACHE_PURGE_JOB_NAME,
    cron,
    deadlineMs: 60_000,
    networkGate: false,
    handler: async () => {
      try {
        return { deleted: briefly(db, () => purgeSearchCache(db, now())), busy: false };
      } catch (error) {
        if (!(error instanceof RunStoreBusyError)) throw error;
        return { deleted: 0, busy: true };
      }
    },
  };
}
