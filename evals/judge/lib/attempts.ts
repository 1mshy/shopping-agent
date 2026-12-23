// A batch for which no model reply came back is asked once more, by the next invocation of its run
// (ruled on 2026-12-22, before any model call). No answer was seen, so nothing can be picked. A reply
// that was invalid, cut or left rows out is the judge's own doing: it stands and is counted.
import type { BatchRecord } from './step.ts';

/** The part of a harness `model_call` event that is read here. */
type Call = { readonly reply: unknown };

/** Whether no call of the batch had a reply (none may have been made: the breaker was open). */
export const unreplied = (r: BatchRecord): boolean =>
  Object.keys(r.verdicts).length === 0 &&
  (r.calls as readonly Call[]).every((call) => call.reply === null);

/** Whether the next invocation asks it once more. */
export const mayAskAgain = (r: BatchRecord): boolean => r.attempt === 1 && unreplied(r);

/** The record that stands for each batch, in the order first asked: the second attempt where there is one. */
export function standing(records: readonly BatchRecord[]): BatchRecord[] {
  const by = new Map<string, BatchRecord>();
  for (const r of records) {
    const before = by.get(r.key);
    const allowed = before === undefined ? r.attempt === 1 : mayAskAgain(before) && r.attempt === 2;
    if (!allowed) throw new Error(`${r.key}: a batch is recorded twice, or out of turn`);
    by.set(r.key, r);
  }
  return [...by.values()];
}
