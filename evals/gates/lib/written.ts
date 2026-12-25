// What the model wrote for a message of a chat, beside what the product made of it. The product
// stores a reply only when it passes its check (chat/reply.ts) and a fixed sentence otherwise; the
// reply itself stays in the run's stored steps, from which this reads it. A record for a person to
// read: no check of a drill looks at it, and one that cannot be read is said to be so.
import type { StoredMessage } from '../../../apps/server/src/chat/store.ts';
import { showsNothing } from '../../../apps/server/src/chat/visible.ts';
import type { RunDetail } from '../../../apps/server/src/runs/store.ts';
import { type Database, schema } from '../../../packages/db/src/index.ts';
import { textOf, toolCallsOf } from '../../../packages/llm/src/index.ts';

export interface Written {
  readonly runId: number | null;
  /** The text parts of the run's last model call, placeholders as the model wrote them. */
  readonly text: string | null;
  /**
   * Why there is no text: no run, a last call with no reply, or a record that cannot be read or does
   * not hold the run's last call for certain. A reply without text has an empty text and its `ended`.
   */
  readonly noText: 'no_run' | 'no_reply' | 'unreadable' | null;
  /** How that last call ended: its reply's stop, or the kind of its failure. */
  readonly ended: string | null;
  /** Whose words the stored message holds: the model's, or a fixed sentence in their place. */
  readonly words: 'own' | 'replaced' | 'not_recorded' | 'none';
  /** The code of that sentence. */
  readonly ending: string | null;
  /** The rule that left the reply out, as the run's detail names it; null too when it is unread. */
  readonly leftOut: string | null;
  /** What code took out of that text before it passed, as the run's detail names it; only then. */
  readonly changed?: string;
}

/** A run's status (null: no such run), its detail and the payloads of its model calls, in order. */
export interface StoredRunShot {
  readonly status: string | null;
  readonly detail: unknown;
  readonly calls: readonly unknown[];
}
export type ReadRun = (db: Database, runId: number) => StoredRunShot;

export const readStoredRun: ReadRun = (db, runId) => {
  const runs = db.orm.select().from(schema.run).all();
  const steps = db.orm.select().from(schema.runStep).all();
  const run = runs.find((r) => r.id === runId);
  return {
    status: run?.status ?? null,
    detail: run?.detail ?? null,
    calls: steps
      .filter((s) => s.runId === runId && s.operationName === 'chat')
      .sort((a, b) => a.index - b.index)
      .map((s) => s.payload),
  };
};

interface StoredCall {
  readonly attempts: readonly {
    readonly reply: {
      readonly content: Parameters<typeof textOf>[0];
      readonly stop: { readonly kind: string };
    } | null;
    readonly failure?: { readonly kind: string } | null;
  }[];
}

const lastAttempt = (payload: unknown) => (payload as StoredCall).attempts.at(-1);
type Attempt = ReturnType<typeof lastAttempt>;

/** Whether the loop takes this call for the model's answer, and a person would see something of it. */
function answers(call: Attempt): boolean {
  if (!call?.reply) return false;
  const { content, stop } = call.reply;
  const ends =
    stop.kind === 'end_turn' || (stop.kind === 'tool_use' && toolCallsOf(content).length === 0);
  return ends && !showsNothing(textOf(content));
}

/**
 * Whether a message with this ending can have come after these last two calls (the loop,
 * packages/agent/src/run/loop.ts, and the chat run, apps/server/src/chat/run.ts). When it cannot, a
 * later call is missing from the record.
 */
function fits(ending: Written['ending'], last: Attempt, before: () => Attempt): boolean {
  switch (ending) {
    case null:
    case 'figures':
    case 'price_touched':
    case 'malformed':
    case 'too_many':
      // An answer that was sent back stands when its second writing comes to nothing.
      return answers(last) || answers(before());
    case 'refused':
      return last?.reply?.stop.kind === 'refusal';
    case 'model_failed':
    case 'too_dear':
      return last?.reply === null;
    case 'no_answer':
    case 'deadline':
    case 'budget':
    case 'breaker_open':
      // The last call of a forced finish may call a tool and stop as an answer does.
      return !answers(last) || toolCallsOf(last?.reply?.content ?? []).length > 0;
    default:
      // A run that was stopped or crashed can end after any call.
      return true;
  }
}

type Read = Pick<Written, 'text' | 'noText' | 'ended' | 'leftOut' | 'changed'>;
function lastCallOf(run: StoredRunShot, ending: Written['ending']): Read {
  const detail = (run.detail ?? {}) as RunDetail;
  const leftOut = detail.reply_left_out ?? null;
  const changed = detail.reply_changed;
  const why = { leftOut, ...(changed === undefined ? {} : { changed }) };
  const unread: Read = { text: null, noText: 'unreadable', ended: null, ...why };
  // With a step missing, the last one stored may not be the last one made. While the run is written
  // as running its steps may still wait for the database, and nothing says so yet.
  if (detail.steps_not_recorded !== undefined || run.status === 'running') return unread;
  try {
    const last = lastAttempt(run.calls.at(-1));
    const before = () => (run.calls.length > 1 ? lastAttempt(run.calls.at(-2)) : undefined);
    if (last === undefined || !fits(ending, last, before)) return unread;
    if (last.reply === null) {
      return { text: null, noText: 'no_reply', ended: last.failure?.kind ?? null, ...why };
    }
    const { content, stop } = last.reply;
    return { text: textOf(content), noText: null, ended: stop.kind, ...why };
  } catch {
    // Trimmed, truncated, or of another shape.
    return unread;
  }
}

/** Never throws. */
export function writtenOf(
  message: StoredMessage | undefined,
  read: (runId: number) => StoredRunShot,
): Written {
  const none = { text: null, ended: null, leftOut: null } as const;
  if (message?.author !== 'assistant') {
    return { runId: null, ...none, noText: 'no_run', words: 'none', ending: null };
  }
  const { runId, ending } = message;
  const words = ending === null ? 'own' : ending === 'not_recorded' ? ending : 'replaced';
  const said = { runId, words, ending } as const;
  if (runId === null) return { ...said, ...none, noText: 'no_run' };
  try {
    return { ...said, ...lastCallOf(read(runId), ending) };
  } catch {
    return { ...said, ...none, noText: 'unreadable' };
  }
}

const WORDS: Record<Written['words'], string> = {
  own: 'the model’s own words',
  replaced: 'replaced',
  not_recorded: 'whose words it holds is not recorded',
  none: 'no answer is stored',
};
/** How the run's last call ended, or why the record does not say. */
function lastCallLine({ ended, noText, text }: Written): string {
  if (noText === 'no_run') return 'no run is named by it';
  if (noText === 'unreadable') return 'its run could not be read whole';
  if (ended === null) return 'its last call had no reply';
  const without = noText === 'no_reply' ? 'reply' : text?.trim() === '' ? 'text' : null;
  return `its last call ended ${ended}${without === null ? '' : `, with no ${without}`}`;
}
/** One line of a report; the text itself is only in the record. */
export const writtenLine = (w: Written): string =>
  [
    `${WORDS[w.words]}${w.ending === null ? '' : ` (${w.ending})`}${w.leftOut === null ? '' : `, rule ${w.leftOut}`}${w.changed === undefined ? '' : `, less its ${w.changed}`}`,
    lastCallLine(w),
  ].join('; ');
export const WRITTEN_NOTE =
  'what the record holds of the model’s words is in the unit’s line (`written`), a record only: no check reads it';
