// The progress stream's reducer (S§5.6 "Progress stream"): one SSE message at a time, checked
// with the shared schemas (`streamEventOf`, `applyBlockPatch`), applied only when it is the next
// event. A message that does not validate, an id that is not the next one, a patch to a block
// never seen or one that leaves it invalid, and anything after `end` are not applied: the state
// is then `broken`, takes nothing more, and the board reads the run's stored state instead. A page that
// is older than its server ends so at the first field it does not know.
import {
  applyBlockPatch,
  type EndEvent,
  type StreamBlock,
  streamEventOf,
} from '@agentic-dasher/shared';

/** One SSE message as the browser hands it over: its `event:`, `id:` and `data:` lines. */
export interface SseMessage {
  readonly event: string;
  readonly id: string;
  readonly data: string;
}

export interface LiveBlock {
  readonly blockId: number;
  readonly block: StreamBlock;
}

export type LiveBreak =
  | 'malformed'
  | 'out_of_order'
  | 'unknown_block'
  | 'duplicate_block'
  | 'bad_patch'
  | 'after_end';

export interface LiveState {
  /** The last seq applied: what a reconnect resumes after. */
  readonly lastSeq: number;
  /** Every block, in the order it first arrived, as patched so far. */
  readonly blocks: readonly LiveBlock[];
  readonly end: EndEvent | null;
  /** Why the live view stopped applying messages; null while it follows the stream. */
  readonly broken: LiveBreak | null;
}

export const EMPTY_LIVE: LiveState = { lastSeq: 0, blocks: [], end: null, broken: null };

export function applyMessage(state: LiveState, message: SseMessage): LiveState {
  if (state.broken !== null) return state;
  const brk = (broken: LiveBreak): LiveState => ({ ...state, broken });
  if (state.end !== null) return brk('after_end');
  const e = streamEventOf(message.event, message.id, message.data);
  if (e === null) return brk('malformed');
  if (e.seq !== state.lastSeq + 1) return brk('out_of_order');
  const lastSeq = e.seq;
  if (e.event === 'end') return { ...state, lastSeq, end: e };
  const at = state.blocks.findIndex((b) => b.blockId === e.blockId);
  if (e.event === 'block') {
    if (at !== -1) return brk('duplicate_block');
    return { ...state, lastSeq, blocks: [...state.blocks, { blockId: e.blockId, block: e.block }] };
  }
  const held = state.blocks[at];
  if (held === undefined) return brk('unknown_block');
  const applied = applyBlockPatch(held.block, e.ops);
  if (!applied.ok) return brk('bad_patch');
  const blocks = state.blocks.map((b, i) => (i === at ? { ...b, block: applied.block } : b));
  return { ...state, lastSeq, blocks };
}

/** The blocks of one type, in arrival order. */
export function blocksOf<K extends StreamBlock['type']>(
  state: LiveState,
  type: K,
): Extract<StreamBlock, { type: K }>[] {
  return state.blocks
    .map((b) => b.block)
    .filter((b): b is Extract<StreamBlock, { type: K }> => b.type === type);
}
