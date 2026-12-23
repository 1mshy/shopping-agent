// One suggestion's card and the person's answer to it (S§5.7 "The confirmation door"). A confirm can
// stay open for about 100 s and nothing here ends it sooner. Once one was answered, or its answer was
// lost, no button is offered until the card was read again: what became of it is on the card. Only a
// refusal that did nothing (busy, not valid) gives the buttons back at once. What the person chose and
// typed where a target price is asked for is held here, so that what the card shows and what is sent
// are one thing.
import type { ChatProposalAnswer, ChatProposalCard } from '@agentic-dasher/shared';
import { t, type Worded } from '../strings.ts';
import {
  asksTheSame,
  canConfirm,
  cardMessage,
  confirmBody,
  isAnswered,
  NOTHING_CHOSEN,
  storedTarget,
  type TargetInput,
} from './card.ts';
import { type ChatDeps, chatError, fateOf, Held, refusedWith } from './deps.ts';

const c = t.chat;

export type Decision = 'confirm' | 'dismiss';

export interface ProposalState extends TargetInput {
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
  ...NOTHING_CHOSEN,
  card: null,
  loading: false,
  loadError: null,
  gone: false,
  acting: null,
  answer: null,
  outdated: false,
  actError: null,
};

/** What is said of a decision whose answer did not come as it should. */
const UNANSWERED = {
  failed: c.answerFailed,
  lost: c.answerLost,
  unread: c.answerUnread,
} as const;

/** Whether a decision can be sent now. */
export function canDecide(state: ProposalState, what: Decision): boolean {
  const { card, acting, outdated, gone } = state;
  if (card === null || acting !== null || outdated || gone) return false;
  return what === 'confirm'
    ? canConfirm(card) && isAnswered(card, state)
    : card.state === 'pending';
}

/** What target price the watch held once this was done, from the door's answer on; else null. */
export function storedOf({ card, acting, answer, outdated, gone }: ProposalState): string | null {
  if (acting !== null || gone) return null;
  if (answer !== null) return storedTarget(answer.applied);
  return outdated || card === null ? null : storedTarget(card.applied);
}

/**
 * The one sentence of the card: what is going on, else the door's answer, else what the card says.
 * Null while a lost answer leaves the card in doubt: "nothing has changed yet" may no longer be true.
 */
export function sentenceOf({ card, acting, answer, outdated, gone }: ProposalState): string | null {
  if (acting !== null) return acting === 'confirm' ? c.confirming : c.dismissing;
  if (gone) return c.cardGone;
  if (answer !== null) return answer.message;
  return outdated || card === null ? null : cardMessage(card);
}

export class ProposalController {
  readonly id: number;
  readonly #deps: ChatDeps;
  readonly #onApplied: () => void;
  readonly #held = new Held<ProposalState>(INITIAL);
  readonly state = this.#held.get;
  readonly subscribe = this.#held.subscribe;
  #issued = 0;
  #applied = 0;
  /** `onApplied` was told. */
  #told = false;

  /** `onApplied` hears that this one was carried out. */
  constructor(id: number, deps: ChatDeps, onApplied: () => void = () => {}) {
    this.id = id;
    this.#deps = deps;
    this.#onApplied = onApplied;
  }

  /** Says once that it was carried out. */
  #carriedOut(): void {
    if (this.#told) return;
    this.#told = true;
    this.#onApplied();
  }

  /** Reads a card again that could still be confirmed, when something else was carried out. */
  refresh(): void {
    const { card, acting, outdated } = this.state();
    if (card?.state === 'pending' && acting === null && !outdated) void this.load();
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

  /** The person chooses to give an amount, or the other choice; what was typed stays. */
  pickTarget(pick: 'amount' | 'none'): void {
    if (this.state().acting === null) this.#held.set({ pick });
  }

  /** The person types the amount, which chooses it. */
  typeTarget(text: string): void {
    if (this.state().acting === null) this.#held.set({ pick: 'amount', text });
  }

  /** `saying`: what is to stay said beside the card once it is read. */
  async load(saying: string | null = null): Promise<void> {
    this.#issued += 1;
    const n = this.#issued;
    this.#held.set({ loading: true });
    try {
      const card = await this.#deps.request<ChatProposalCard>('GET', `/chat/proposals/${this.id}`);
      if (n <= this.#applied) return;
      if (typeof card?.state !== 'string') throw new TypeError('no card in it');
      this.#applied = n;
      const { card: was, outdated, answer } = this.state();
      const lost = outdated && answer === null;
      this.#held.set({
        card,
        ...(was !== null && asksTheSame(was, card) ? {} : NOTHING_CHOSEN),
        answer: null,
        outdated: false,
        loadError: null,
        // What became of a lost answer is on the card. One still pending would alone read as if
        // nothing had been pressed.
        actError: lost && card.state === 'pending' ? c.readAfterLost : saying,
      });
      // Found out by reading: its confirm was lost or in doubt, or was pressed elsewhere.
      if (was !== null && was.state !== 'applied' && card.state === 'applied') this.#carriedOut();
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
    const { card } = this.state();
    if (card === null || !canDecide(this.state(), what)) return;
    const body = what === 'confirm' ? confirmBody(card, this.state()) : {};
    let saying: string | null = null;
    this.#held.set({ acting: what, actError: null });
    try {
      const answer = await this.#deps.request<ChatProposalAnswer>(
        'POST',
        `/chat/proposals/${this.id}/${what}`,
        body,
      );
      if (typeof answer?.message !== 'string') throw new TypeError('no answer in it');
      this.#held.set({ acting: null, answer, outdated: true });
      if (answer.result === 'applied') this.#carriedOut();
    } catch (err) {
      if (refusedWith(err, 'not_found')) {
        this.#held.set({ acting: null, gone: true });
        return;
      }
      const fate = fateOf(err);
      if (refusedWith(err, 'invalid')) {
        // The card is not the one this answered: what it asks now is read, and nothing was done.
        saying = c.refusedNothingDone;
        this.#held.set({ acting: null, actError: saying });
      } else if (refusedWith(err, 'busy') || fate === 'refused') {
        this.#held.set({
          acting: null,
          actError: fate === 'refused' ? c.refusedNothingDone : c.nothingDone,
        });
        return;
      } else this.#held.set({ acting: null, outdated: true, actError: UNANSWERED[fate] });
    }
    // A card read before the answer must not come after it.
    this.#applied = this.#issued;
    await this.load(saying);
  }
}
