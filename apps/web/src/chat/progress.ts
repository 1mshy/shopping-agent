// The stream of an answer in progress (S§5.7 "Chat run", "The stream"): each `block` is the whole of
// what there is to show, tool names, states and ids, so the newest replaces the last; `end` says only
// that the stored conversation is to be read. It carries no word of the model's.
import { AnswerEnd, AnswerProgress } from '@agentic-dasher/shared';
import type { StreamMessage } from '../http.ts';
import { t, worded } from '../strings.ts';

const c = t.chat;

export type ProgressMessage =
  | { readonly kind: 'block'; readonly progress: AnswerProgress }
  | { readonly kind: 'end' }
  /** Not a message of this contract. */
  | { readonly kind: 'malformed' };

export function progressMessage({ event, data }: StreamMessage): ProgressMessage {
  let payload: unknown;
  try {
    payload = JSON.parse(data);
  } catch {
    return { kind: 'malformed' };
  }
  if (event === 'end') {
    return AnswerEnd.safeParse(payload).success ? { kind: 'end' } : { kind: 'malformed' };
  }
  const block = AnswerProgress.safeParse(payload);
  return block.success ? { kind: 'block', progress: block.data } : { kind: 'malformed' };
}

/**
 * What the answer is doing: the last tool still running by its kind, else the model is asked; before
 * the first snapshot no more than that it is being written.
 */
export function progressLine(progress: AnswerProgress | null): string {
  if (progress === null) return c.progressWriting;
  const running = progress.tools.findLast((tool) => tool.state === 'running');
  return running === undefined
    ? c.progressAsking
    : worded(c.tool, running.name, c.toolUnknown).text;
}
