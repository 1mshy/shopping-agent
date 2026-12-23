// One suggestion's card and the person's answer to it (S§5.7 "The confirmation door"). A confirm can
// stay open for about 100 s and nothing here ends it sooner. Once one was sent, no button is offered
// until the card was read again: its answer, or what became of one that was lost, is on the card.
import type { ChatProposalAnswer, ChatProposalCard } from '@agentic-dasher/shared';
import { t, type Worded } from '../strings.ts';
import { canConfirm } from './card.ts';
import { type ChatDeps, chatError, Held, refusedWith } from './deps.ts';

const c = t.chat;

export type Decision = 'confirm' | 'dismiss';

export interface ProposalState {
  readonly card: ChatProposalCard | null;
  readonly loading: boolean;
  readonly loadError: Worded | null;
  /** No such suggestion any more. */
  readonly gone: boolean;
  readonly acting: Decision | null;
  /** The door's answer, until the card was read after it. */
  readonly answer: ChatProposalAnswer | null;
  /** An answer came, or was lost, and the card is from before it. */
  readonly outdated: boolean;
  readonly actError: string | null;
}

const INITIAL: ProposalState = {
  card: null,
  loading: false,
  loadError: null,
  gone: false,
  acting: null,
  answer: null,
  outdated: false,
  actError: null,
};

/** Whether a decision can be sent now. */
export function canDecide(state: ProposalState, what: Decision): boolean {
  const { card, acting, outdated, gone } = state;
  if (card === null || acting !== null || outdated || gone) return false;
  return what === 'confirm' ? canConfirm(card) : card.state === 'pending';
}

/**
 * The one sentence of the card: what is going on, else the door's answer, else what the card says.
 * Null while a lost answer leaves the card in doubt: "nothing has changed yet" may no longer be true.
 */
export function sentenceOf({ card, acting, answer, outdated, gone }: ProposalState): string | null {
  if (acting !== null) return acting === 'confirm' ? c.confirming : c.dismissing;
  if (gone) return c.cardGone;
  if (answer !== null) return answer.message;
  return outdated ? null : (card?.message ?? null);
}

export class ProposalController {
  readonly id: number;
  readonly #deps: ChatDeps;
  readonly #held = new Held<ProposalState>(INITIAL);
  readonly state = this.#held.get;
  readonly subscribe = this.#held.subscribe;
  #issued = 0;
  #applied = 0;

  constructor(id: number, deps: ChatDeps) {
    this.id = id;
    this.#deps = deps;
  }

  /** Reads the card when it was never read. */
  open(): void {
    const { card, loading, gone } = this.state();
    if (card === null && !loading && !gone) void this.load();
  }

  /** The person asks for the card as it is now. */
  look(): Promise<void> {
    this.#held.set({ actError: null });
    return this.load();
  }

  /** The conversation says the suggestion is in this state: a card that differs is read again. */
  heard(state: ChatProposalCard['state']): void {
    const { card, acting } = this.state();
    if (card !== null && acting === null && card.state !== state) void this.load();
  }

  async load(): Promise<void> {
    this.#issued += 1;
    const n = this.#issued;
    this.#held.set({ loading: true });
    try {
      const card = await this.#deps.request<ChatProposalCard>('GET', `/chat/proposals/${this.id}`);
      if (n <= this.#applied) return;
      this.#applied = n;
      const settled = card.state !== 'pending';
      this.#held.set({
        card,
        answer: null,
        outdated: false,
        loadError: null,
        // What became of a lost answer is on the card, once it is no longer pending.
        ...(settled ? { actError: null } : {}),
      });
    } catch (err) {
      if (n <= this.#applied) return;
      this.#applied = n;
      if (refusedWith(err, 'not_found')) this.#held.set({ gone: true });
      else this.#held.set({ loadError: chatError(err) });
    } finally {
      if (n === this.#issued) this.#held.set({ loading: false });
    }
  }

  async decide(what: Decision): Promise<void> {
    if (!canDecide(this.state(), what)) return;
    this.#held.set({ acting: what, actError: null });
    try {
      const answer = await this.#deps.request<ChatProposalAnswer>(
        'POST',
        `/chat/proposals/${this.id}/${what}`,
        {},
      );
      this.#held.set({ acting: null, answer, outdated: true });
    } catch (err) {
      if (refusedWith(err, 'not_found')) {
        this.#held.set({ acting: null, gone: true });
        return;
      }
      if (refusedWith(err, 'busy') || refusedWith(err, 'invalid')) {
        const actError = refusedWith(err, 'busy') ? c.nothingDone : c.refusedNothingDone;
        this.#held.set({ acting: null, actError });
        return;
      }
      this.#held.set({ acting: null, outdated: true, actError: c.answerLost });
    }
    // A card read before the answer must not come after it.
    this.#applied = this.#issued;
    await this.load();
  }
}
