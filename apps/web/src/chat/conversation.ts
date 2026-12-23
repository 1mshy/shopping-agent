// One conversation on screen (S§5.7 "Chat run"): what is stored, read from the server, and the answer
// in progress, followed on its stream. The stored conversation is the only source of words; the
// stream only says what the answer is doing and when to read again. When a source is closed is
// search/follow.ts's decision, as for the results board.
//
// - Reads may overlap: an answer older than one already applied is dropped.
// - An answer is followed by itself once. A stream that was refused, gave up or sent something this
//   cannot read leaves the rest to the person ("follow again"), so nothing here goes round in circles.
// - A Stop names the answer its button was shown for, and is sent only while that one is in progress.
import type {
  AnswerProgress,
  CancelAnswerResponse,
  ConversationResponse,
  PostMessageResponse,
} from '@agentic-dasher/shared';
import { ApiFailure } from '../http.ts';
import { afterStreamError, NO_ERRORS } from '../search/follow.ts';
import { t, type Worded } from '../strings.ts';
import { type ChatDeps, chatError, fateOf, Held, plain, refusedWith } from './deps.ts';
import { progressLine, progressMessage } from './progress.ts';
import { ProposalController } from './proposal.ts';

const c = t.chat;

export interface SendError {
  readonly words: Worded;
  /**
   * What it hangs on: `here`, an answer in this conversation, and `unsure`, whether the message was
   * saved, are over once an answer that was in progress here has ended and was read.
   */
  readonly about: 'here' | 'unsure' | 'other';
  /** Another conversation whose answer is in the way, to be opened from here. */
  readonly answering: number | null;
}

export interface ConversationState {
  readonly conversation: ConversationResponse | null;
  readonly notFound: boolean;
  /** The last read's failure; what was read before stays. */
  readonly readError: Worded | null;
  /** A read is on its way whose answer will count. */
  readonly reading: boolean;
  /** The newest snapshot of the answer followed. */
  readonly progress: AnswerProgress | null;
  /** The answer whose stream is open. */
  readonly following: number | null;
  /** The answer whose stream said that it ended: it cannot be stopped any more. */
  readonly ended: number | null;
  readonly gaveUp: boolean;
  readonly streamError: Worded | null;
  readonly sending: boolean;
  readonly sendError: SendError | null;
  /** The answer a Stop was sent for. */
  readonly stopping: number | null;
  readonly stopError: Worded | null;
  /** An answer that was in progress here has ended and what is stored was read. */
  readonly arrived: boolean;
}

const INITIAL: ConversationState = {
  conversation: null,
  notFound: false,
  readError: null,
  reading: false,
  progress: null,
  following: null,
  ended: null,
  gaveUp: false,
  streamError: null,
  sending: false,
  sendError: null,
  stopping: null,
  stopError: null,
  arrived: false,
};

/** The answer that can still be stopped, by the id of the message it answers; null for none. */
export function inProgress({ conversation, ended }: ConversationState): number | null {
  const answers = conversation?.run?.answers ?? null;
  return answers === ended ? null : answers;
}

/** The one line that says how the answer goes; null while there is nothing to say. */
export function stateLine(state: ConversationState): string | null {
  const { conversation, following, stopping, progress } = state;
  if (!conversation?.run) return state.arrived ? c.answerHere : null;
  const answers = inProgress(state);
  if (answers === null) {
    return state.reading || state.readError === null ? c.progressEnded : c.progressUnread;
  }
  if (stopping === answers) return c.progressStopping;
  return following === answers ? progressLine(progress) : c.progressUnfollowed;
}

/** The conversation being answered, as a 409 `answering` names it; null when it names none. */
function answeringIn(err: unknown): number | null {
  const details = err instanceof ApiFailure ? err.details : null;
  const { conversationId: id } = (details ?? {}) as { conversationId?: unknown };
  return typeof id === 'number' && Number.isSafeInteger(id) && id > 0 ? id : null;
}

/** Why a message was not taken, or may not have been, in the conversation `here`. */
function sendError(err: unknown, here: number): SendError {
  const say = (text: string, about: SendError['about'] = 'other'): SendError => ({
    words: plain(text),
    about,
    answering: null,
  });
  if (refusedWith(err, 'answering')) {
    const where = answeringIn(err);
    if (where === null) return say(c.answeringSomewhere);
    if (where === here) return say(c.answeringHere, 'here');
    return { ...say(c.answeringElsewhere), answering: where };
  }
  if (refusedWith(err, 'invalid')) return say(c.sendInvalid);
  if (refusedWith(err, 'busy')) return say(c.sendBusy);
  if (err instanceof ApiFailure && err.status === 401) return say(c.sendSignedOut);
  switch (fateOf(err)) {
    case 'refused':
      return say(c.sendRefused);
    case 'failed':
      return say(c.sendFailed, 'unsure');
    case 'lost':
      return say(c.sendLost, 'unsure');
    case 'unread':
      return say(c.sendUnread, 'unsure');
  }
}

/** What a send's error still says once nothing is being answered here; `over`: an answer just ended. */
function whenIdle(error: SendError | null, over: boolean): SendError | null {
  if (error === null || error.about === 'other') return error;
  if (over) return null;
  // The answer in the way had ended before it was ever seen here: the person is still told why.
  return error.about === 'here'
    ? { words: plain(c.answeringEnded), about: 'other', answering: null }
    : error;
}

export class ConversationController {
  readonly id: number;
  readonly #deps: ChatDeps;
  readonly #held = new Held<ConversationState>(INITIAL);
  readonly state = this.#held.get;
  readonly subscribe = this.#held.subscribe;
  readonly #cards = new Map<number, ProposalController>();
  /** Raised when the view goes: what was asked before then changes nothing any more. */
  #visit = 0;
  #issued = 0;
  #applied = 0;
  /** The answer whose stream was last opened, still open or not. */
  #followed: number | null = null;
  #close: () => void = () => {};

  constructor(id: number, deps: ChatDeps) {
    this.id = id;
    this.#deps = deps;
  }

  start(): void {
    void this.read();
  }

  dispose(): void {
    this.#visit += 1;
    this.#close();
    this.#followed = null;
    this.#held.set({ following: null, reading: false, sending: false, stopping: null });
  }

  /** The card of a suggestion of this conversation: one for each, however often it is drawn. */
  card(proposalId: number): ProposalController {
    const card =
      this.#cards.get(proposalId) ??
      new ProposalController(proposalId, this.#deps, () => this.#changed(proposalId));
    this.#cards.set(proposalId, card);
    return card;
  }

  /** A suggestion was carried out: what the others would do may be something else now. */
  #changed(by: number): void {
    for (const [id, card] of this.#cards) if (id !== by) card.refresh();
  }

  async read(): Promise<void> {
    const visit = this.#visit;
    this.#issued += 1;
    const n = this.#issued;
    const late = () => visit !== this.#visit || n <= this.#applied;
    this.#held.set({ reading: true });
    try {
      const conversation = await this.#deps.request<ConversationResponse>(
        'GET',
        `/chat/conversations/${this.id}`,
      );
      if (late()) return;
      if (!Array.isArray(conversation?.messages)) throw new TypeError('no conversation in it');
      this.#applied = n;
      this.#held.set({ readError: null });
      this.#stored(conversation);
    } catch (err) {
      if (late()) return;
      this.#applied = n;
      if (refusedWith(err, 'not_found')) this.#gone();
      else this.#held.set({ readError: chatError(err) });
    } finally {
      if (visit === this.#visit && n === this.#issued) this.#held.set({ reading: false });
    }
  }

  /** Sends a message; whether it was saved, so that what was typed can go. */
  async send(text: string): Promise<boolean> {
    if (this.state().sending) return false;
    const visit = this.#visit;
    this.#held.set({ sending: true, sendError: null, arrived: false });
    try {
      const { message, run } = await this.#deps.request<PostMessageResponse>(
        'POST',
        `/chat/conversations/${this.id}/messages`,
        { text },
      );
      if (visit !== this.#visit) return true;
      this.#held.set({ sending: false });
      const { conversation } = this.state();
      if (conversation === null) {
        void this.read();
        return true;
      }
      // Newer than any read already sent: one of those would take the message away again.
      this.#applied = this.#issued;
      const before = conversation.messages.filter((m) => m.id !== message.id);
      this.#stored({ ...conversation, messages: [...before, message], run });
      // An answer that ended while it was not followed is not among those above.
      void this.read();
      return true;
    } catch (err) {
      if (visit !== this.#visit) return false;
      this.#held.set({ sending: false });
      this.#notSent(err);
      return false;
    }
  }

  #notSent(err: unknown): void {
    if (refusedWith(err, 'not_found')) {
      this.#gone();
      return;
    }
    const error = sendError(err, this.id);
    this.#held.set({ sendError: error });
    if (error.about === 'other') return;
    // What is stored says whether it was saved, and which answer is in the way. A read sent before
    // this refusal may be from before either.
    this.#applied = this.#issued;
    void this.read();
  }

  /** Stops the answer to this message; sends nothing when another one, or none, is in progress. */
  async stop(answers: number): Promise<void> {
    if (inProgress(this.state()) !== answers) return this.read();
    if (this.state().stopping === answers) return;
    const visit = this.#visit;
    this.#held.set({ stopping: answers, stopError: null });
    try {
      const { ok } = await this.#deps.request<CancelAnswerResponse>(
        'POST',
        `/chat/conversations/${this.id}/cancel`,
        { answers },
      );
      if (visit !== this.#visit) return;
      // Over already: what is stored says how it ended.
      if (!ok && this.state().stopping === answers) this.#held.set({ stopping: null });
    } catch (err) {
      if (visit !== this.#visit) return;
      // A Stop of an earlier answer says nothing of the one in progress now.
      if (this.state().stopping === answers) {
        this.#held.set({ stopping: null, stopError: chatError(err) });
      }
    }
    await this.read();
  }

  /** The person asks to follow the answer in progress again. */
  refollow(): void {
    const answers = inProgress(this.state());
    if (answers === null) void this.read();
    else this.#follow(answers);
  }

  /** Deleted, which nothing undoes: no read sent before brings it back. */
  #gone(): void {
    this.#close();
    this.#applied = this.#issued;
    this.#held.set({ notFound: true, readError: null, following: null });
  }

  /** What is stored now: shown, and its answer in progress followed. */
  #stored(conversation: ConversationResponse): void {
    const was = this.state();
    const answers = conversation.run?.answers ?? null;
    const over = was.conversation?.run != null && answers !== was.conversation.run.answers;
    this.#held.set({
      conversation,
      arrived: answers === null && (over || was.arrived),
      stopping: was.stopping === answers ? was.stopping : null,
      // Each is about an answer that is not in progress any more.
      ...(over || answers === null ? { stopError: null } : {}),
      ...(answers === null ? { sendError: whenIdle(was.sendError, over) } : {}),
    });
    for (const { id, state } of conversation.proposals) this.#cards.get(id)?.heard(state);
    if (answers === null) {
      this.#close();
      this.#held.set({ following: null, progress: null, gaveUp: false, streamError: null });
    } else if (answers !== was.ended && answers !== this.#followed) {
      this.#follow(answers);
    }
  }

  #follow(answers: number): void {
    this.#close();
    this.#followed = answers;
    this.#held.set({ following: answers, progress: null, gaveUp: false, streamError: null });
    const path = `/chat/conversations/${this.id}/events`;
    let errors = NO_ERRORS;
    let open = true;
    const stop = () => {
      open = false;
      stream.close();
      this.#held.set({ following: null });
    };
    const stream = this.#deps.openStream(
      path,
      ['block', 'end'],
      (message) => {
        if (!open) return;
        errors = NO_ERRORS;
        const m = progressMessage(message);
        if (m.kind === 'block' && m.progress.answers === answers) {
          this.#held.set({ progress: m.progress });
          return;
        }
        stop();
        if (m.kind === 'end') this.#held.set({ ended: answers, progress: null });
        if (m.kind === 'malformed') this.#held.set({ gaveUp: true });
        // Also for a snapshot of another answer: a reconnect found a later one, which the read names.
        void this.read();
      },
      (closed) => {
        if (!open) return;
        const step = afterStreamError(errors, closed, this.#deps.now());
        errors = step.row;
        if (step.close === null) return;
        stop();
        if (step.close === 'gave_up') this.#held.set({ gaveUp: true });
        void this.read();
        if (step.close === 'refused') void this.#whyRefused(path, answers);
      },
    );
    this.#close = () => {
      open = false;
      stream.close();
      this.#close = () => {};
    };
  }

  /** A browser does not say why a stream was refused: asked apart, for the one it can act on. */
  async #whyRefused(path: string, answers: number): Promise<void> {
    const visit = this.#visit;
    const status = await this.#deps.streamStatus(path);
    if (visit !== this.#visit || status !== 429) return;
    if (inProgress(this.state()) !== answers || this.state().following !== null) return;
    this.#held.set({ streamError: plain(c.error.too_many_streams ?? c.errorUnknown) });
  }
}
