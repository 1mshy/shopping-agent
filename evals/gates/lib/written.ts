// What the model wrote for a message of a chat, beside what the product made of it. The product
// stores a reply only when it passes its check (chat/reply.ts) and a fixed sentence otherwise; the
// reply itself stays in the run's stored steps, from which this reads it. A record for a person to
// read: no check of a drill looks at it, and one that cannot be read is said to be so.
import type { StoredMessage } from '../../../apps/server/src/chat/store.ts';
import type { RunDetail } from '../../../apps/server/src/runs/store.ts';
import { type Database, schema } from '../../../packages/db/src/index.ts';
import { textOf } from '../../../packages/llm/src/index.ts';

export interface Written {
  readonly runId: number | null;
  /** The text parts of the run's last model call, placeholders as the model wrote them. */
  readonly text: string | null;
  /** Why there is no text: no run, a last call with no reply, or a record that cannot be read. */
  readonly noText: 'no_run' | 'no_reply' | 'unreadable' | null;
  /** How that last call ended: its reply's stop, or the kind of its failure. */
  readonly ended: string | null;
  /** Whose words the stored message holds: the model's, or a fixed sentence in their place. */
  readonly words: 'own' | 'replaced' | 'not_recorded' | 'none';
  /** The code of that sentence. */
  readonly ending: string | null;
  /** The rule that left the reply out, as the run's detail names it; null too when it is unread. */
  readonly leftOut: string | null;
}

/** A run's detail and the payloads of its model calls, in order. */
export interface StoredRunShot {
  readonly detail: unknown;
  readonly calls: readonly unknown[];
}
export type ReadRun = (db: Database, runId: number) => StoredRunShot;

export const readStoredRun: ReadRun = (db, runId) => {
  const runs = db.orm.select().from(schema.run).all();
  const steps = db.orm.select().from(schema.runStep).all();
  return {
    detail: runs.find((r) => r.id === runId)?.detail ?? null,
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

type Read = Pick<Written, 'text' | 'noText' | 'ended' | 'leftOut'>;
function lastCallOf(run: StoredRunShot): Read {
  const detail = (run.detail ?? {}) as RunDetail;
  const leftOut = detail.reply_left_out ?? null;
  const unread: Read = { text: null, noText: 'unreadable', ended: null, leftOut };
  // With a step missing, the last one stored may not be the last one made.
  if (detail.steps_not_recorded !== undefined) return unread;
  try {
    const last = (run.calls.at(-1) as StoredCall).attempts.at(-1);
    if (last === undefined) return unread;
    if (last.reply === null) {
      return { text: null, noText: 'no_reply', ended: last.failure?.kind ?? null, leftOut };
    }
    const { content, stop } = last.reply;
    return { text: textOf(content), noText: null, ended: stop.kind, leftOut };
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
    return { ...said, ...lastCallOf(read(runId)) };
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
const NO_TEXT: Record<NonNullable<Written['noText']>, string> = {
  no_run: 'no run is named by it',
  no_reply: 'its last call had no reply',
  unreadable: 'its run could not be read',
};
/** One line of a report; the text itself is only in the record. */
export const writtenLine = (w: Written): string =>
  [
    `${WORDS[w.words]}${w.ending === null ? '' : ` (${w.ending})`}${w.leftOut === null ? '' : `, rule ${w.leftOut}`}`,
    ...(w.noText === null ? [] : [NO_TEXT[w.noText]]),
  ].join('; ');
export const WRITTEN_NOTE =
  'what the model wrote is in the unit’s line (`written`), a record only: no check reads it';
