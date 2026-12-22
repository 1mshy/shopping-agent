// What a chat run's tools work on (S§5.7 "Chat tools"). Code builds the scope from the session and
// the stored conversation before the run; no tool takes any of it as an argument, so nothing a
// model writes can change whose rows it reads or which market it searches.
import type { Database } from '@agentic-dasher/db';
import type { Timers } from '../scheduler/time.ts';
import type { SearchService } from '../search/types.ts';
import type { UserMarketSetting, WatchService } from '../watches/service.ts';

export interface ChatScope {
  readonly profileId: number;
  /** The profile's market from settings; null until it is set. */
  readonly market: UserMarketSetting | null;
  /**
   * Every message the person wrote in this conversation, as typed. Never model text, a tool result
   * or page text: an amount in one of these is what lets a watch's target be set (amount.ts).
   */
  readonly userMessages: readonly string[];
  /** Epoch milliseconds. */
  readonly now: () => number;
  /** The run's signal: once it fires no tool starts a search or a write. */
  readonly signal: AbortSignal;
}

/** The services the tools call: the ones the UI's routes call, and only these of their functions. */
export interface ChatServices {
  /** Read only, for the ownership and title lookups of stored.ts. */
  readonly db: Database;
  readonly search: Pick<SearchService, 'start' | 'cancel' | 'get' | 'settled'>;
  readonly watches: Pick<WatchService, 'create' | 'runLookup' | 'list' | 'get' | 'update'>;
  /** The wait for a search; Node's by default. */
  readonly timers?: Timers;
  /** Hears an error the model is told of only as a fixed sentence. */
  readonly onError?: (error: unknown, context: string) => void;
}
