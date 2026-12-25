// What a chat run's tools work on (S§5.7 "Chat tools"). Code builds the scope from the session and
// the stored conversation before the run; no tool takes any of it as an argument, so nothing a
// model writes can change whose rows it reads or which market it searches. The tools hold no
// database and no function that writes a watch: only the functions of `ChatServices`.
import type { Timers } from '../scheduler/time.ts';
import type { SearchService } from '../search/types.ts';
import type { UserMarketSetting, WatchService } from '../watches/service.ts';
import type { ShownResult } from './pins.ts';
import type { ProposalStore } from './proposals.ts';
import type { UserMessages } from './store.ts';
import type { StoredReads } from './stored.ts';

export interface ChatScope {
  readonly profileId: number;
  /** The profile's market from settings; null until it is set. */
  readonly market: UserMarketSetting | null;
  /**
   * Every message the person wrote in this conversation, as typed. Never model text, a tool result
   * or page text: a host name in one of these is what lets a query hold it (plain-query.ts), and
   * a barcode in one is what lets a query hold that (amount.ts). Its type is made only by the chat
   * store's `userMessagesOf`, from the rows the person wrote.
   */
  readonly userMessages: UserMessages;
  /** Epoch milliseconds. */
  readonly now: () => number;
  /** The run's signal: once it fires no tool starts a search or makes a proposal. */
  readonly signal: AbortSignal;
  /** What this run has used of its limits: one object per run (`newRunCounts`). */
  readonly counts: RunCounts;
  /** What each tool result showed, noted by the tools: a reply is pinned to it (pins.ts). */
  readonly shown: ShownResult[];
}

export interface RunCounts {
  /** Searches started. */
  searches: number;
  /** Proposals kept. */
  proposals: number;
}
export const newRunCounts = (): RunCounts => ({ searches: 0, proposals: 0 });

/** The watch service's reads. */
export type ChatWatches = Pick<WatchService, 'list' | 'get'>;

interface Shared {
  /** The lookups (`storedReads`): those within a profile, and those by ids its own rows gave. */
  readonly stored: StoredReads;
  /** Hears an error the caller is told of only as a fixed sentence, or not at all. */
  readonly onError?: (error: unknown, context: string) => void;
}

/** What the tools call. */
export interface ChatServices extends Shared {
  readonly search: Pick<SearchService, 'start' | 'cancel' | 'get' | 'settled'>;
  readonly watches: ChatWatches;
  readonly proposals: ProposalStore;
  /** The wait for a search; Node's by default. */
  readonly timers?: Timers;
}

/** What applying a confirmed proposal calls (apply.ts): the functions the UI's routes call. */
export interface ApplyServices extends Shared {
  readonly watches: ChatWatches & Pick<WatchService, 'create' | 'market' | 'runLookup' | 'update'>;
}
