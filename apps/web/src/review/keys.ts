// The queue's keys. Each one has a button that does the same, and the person can turn them off.
import { MATCH_RELATIONS, type MatchRelation, type ReviewVerdict } from '@agentic-dasher/shared';
import type { Step } from './steps.ts';

/** What is read of a KeyboardEvent. */
export interface KeyPress {
  readonly key: string;
  readonly repeat: boolean;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly altKey: boolean;
  readonly shiftKey: boolean;
  readonly isComposing: boolean;
  readonly defaultPrevented: boolean;
  readonly target: unknown;
}

export type Action =
  | { readonly do: 'answer'; readonly value: MatchRelation | ReviewVerdict }
  | { readonly do: 'open' | 'undo' | 'change' | 'back' | 'on' | 'blank' };

/** The answers of a relation in the order of their keys, 1 to 7. */
export const RELATIONS = MATCH_RELATIONS;
export const VERDICT_KEYS = { yes: 'y', no: 'n', unclear: 'u' } as const satisfies Record<
  ReviewVerdict,
  string
>;
export const VERDICTS = ['yes', 'no', 'unclear'] as const satisfies readonly ReviewVerdict[];
/** Leaves a price or a first offer blank, in a file whose format has that. */
export const BLANK_KEY = 'b';

const EVERYWHERE: Readonly<Record<string, Exclude<Action['do'], 'answer'>>> = {
  o: 'open',
  z: 'undo',
  c: 'change',
  arrowleft: 'back',
  arrowright: 'on',
};
const NO_LETTERS = new Set(['checkbox', 'radio', 'button', 'submit']);

/** Whether a key pressed there is one typed into it. */
function takesKeys(target: unknown): boolean {
  if (typeof target !== 'object' || target === null) return false;
  const at = target as { tagName?: string; type?: string; isContentEditable?: boolean };
  if (at.isContentEditable === true || at.tagName === 'TEXTAREA' || at.tagName === 'SELECT') {
    return true;
  }
  return at.tagName === 'INPUT' && !NO_LETTERS.has(at.type ?? 'text');
}

/** What a key does at this question (null: no question is up); null for nothing. */
export function actionOf(e: KeyPress, question: Step['question'] | null): Action | null {
  if (e.ctrlKey || e.metaKey || e.altKey) return null;
  // A key acts by the sign it gives: on some keyboards a digit needs Shift. A key with a name gives
  // none, and with Shift the arrows mark text, as in the box of what a shop answered.
  if (e.shiftKey && e.key.length > 1) return null;
  if (e.repeat || e.isComposing || e.defaultPrevented || takesKeys(e.target)) return null;
  const key = e.key.toLowerCase();
  if (question === 'relation' && /^[1-7]$/.test(key)) {
    return { do: 'answer', value: RELATIONS[Number(key) - 1] as MatchRelation };
  }
  if (question === 'price' || question === 'headline') {
    const value = VERDICTS.find((v) => VERDICT_KEYS[v] === key);
    if (value !== undefined) return { do: 'answer', value };
    if (key === BLANK_KEY) return { do: 'blank' };
  }
  return Object.hasOwn(EVERYWHERE, key) ? { do: EVERYWHERE[key] as 'open' } : null;
}
