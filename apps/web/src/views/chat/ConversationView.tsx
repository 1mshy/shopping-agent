// One conversation (S§5.7 "Chat run"): its stored messages, the answer in progress with its Stop, the
// suggestions' cards and the box to write in. What it does is chat/conversation.ts's.
import {
  type FormEvent,
  type ReactNode,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  type ConversationController,
  type ConversationState,
  inProgress,
  stateLine,
} from '../../chat/conversation.ts';
import { messageViews, suggestionLetters, unanswered } from '../../chat/messages.ts';
import { keepPlace } from '../../chat/place.ts';
import { t } from '../../strings.ts';
import { Button, Form, formatTime, useFocusHeld, WordedText } from '../../ui.tsx';
import { focusCard, ProposalCard } from './ProposalCard.tsx';
import { MessageItem } from './Reply.tsx';

const c = t.chat;

function Errors({ state, onOpen }: { state: ConversationState; onOpen: (id: number) => void }) {
  const { readError, streamError, stopError, sendError } = state;
  const answering = sendError?.answering ?? null;
  return (
    <div role="alert">
      {(
        [
          ['read', readError],
          ['stream', streamError],
          ['stop', stopError],
          ['send', sendError?.words ?? null],
        ] as const
      ).map(
        ([key, e]) =>
          e !== null && (
            <p key={key} className="msg error">
              <WordedText value={e} />
            </p>
          ),
      )}
      {answering !== null && (
        <button type="button" onClick={() => onOpen(answering)}>
          {c.openAnswering}
        </button>
      )}
    </div>
  );
}

export function ConversationView({
  controller,
  onOpen,
  onBack,
  newConversation,
}: {
  controller: ConversationController;
  onOpen: (id: number) => void;
  onBack: () => void;
  newConversation: ReactNode;
}) {
  const state = useSyncExternalStore(controller.subscribe, controller.state, controller.state);
  const [draft, setDraft] = useState('');
  const input = useRef<HTMLTextAreaElement>(null);
  // "Follow the answer again" and "Read it again" go once they did that; the box is beside them.
  const hold = useFocusHeld(input);
  const inputId = useId();
  const answers = inProgress(state);

  useEffect(() => {
    controller.start();
    return () => controller.dispose();
  }, [controller]);

  // A way back to this conversation ends where it was left, once there is a page to move in.
  const read = state.conversation !== null;
  useLayoutEffect(() => (read ? keepPlace() : undefined), [read]);

  // The Stop button goes with its answer: focus that was on it goes to the box, not to nowhere, and the
  // box comes into sight. Whether it was on Stop is not asked (Safari gives a button pressed by mouse no
  // focus), so the row Stop stood in tells: a person who has it out of the window reads elsewhere, and
  // is let be.
  const wasAnswering = useRef(false);
  const stopRow = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (wasAnswering.current && answers === null && document.activeElement === document.body) {
      const row = stopRow.current?.getBoundingClientRect();
      if (row && row.bottom >= 0 && row.top < window.innerHeight) input.current?.focus();
    }
    wasAnswering.current = answers !== null;
  }, [answers]);

  async function send(e: FormEvent) {
    e.preventDefault();
    if (draft.trim() === '') return;
    if (await controller.send(draft)) setDraft('');
    input.current?.focus();
  }

  const back = (
    <button type="button" onClick={onBack}>
      {c.back}
    </button>
  );
  // One that does not exist, or was deleted while its answer was still ending, is that sentence alone.
  if (state.notFound) {
    return (
      <section className="chat">
        {back}
        <p role="alert" className="msg error">
          {c.error.not_found}
        </p>
      </section>
    );
  }
  const { conversation, sending, stopping, gaveUp, readError, following } = state;
  const line = stateLine(state);
  const stored = conversation?.messages ?? [];
  const shown = messageViews(stored, conversation?.proposals ?? [], formatTime);
  const silent = new Set(stored.filter(unanswered).map((m) => m.id));
  const letters = suggestionLetters(conversation?.proposals ?? []);
  const suggestion = (id: number) => c.cardTitle(letters.get(id) ?? null);
  const cards = (ids: readonly number[]) =>
    ids.map((id) => (
      <ProposalCard key={id} controller={controller.card(id)} name={suggestion(id)} />
    ));
  return (
    <section className="chat">
      {back}
      <h1>{c.title}</h1>
      {conversation === null && readError === null && <p className="muted">{t.loading}</p>}
      {conversation !== null && stored.length === 0 && <p className="muted">{c.noMessages}</p>}
      {/* biome-ignore lint/a11y/noRedundantRoles: a list drawn without markers is no list to Safari. */}
      <ul className="plain" role="list" aria-label={c.messagesLabel}>
        {shown.messages.map((m) => (
          <MessageItem
            key={m.id}
            message={m}
            unanswered={silent.has(m.id)}
            suggestion={suggestion}
            onSuggestion={focusCard}
            newConversation={newConversation}
          >
            {cards(m.proposalIds)}
          </MessageItem>
        ))}
      </ul>
      {shown.loose.length > 0 && (
        <section>
          <h2>{c.looseProposals}</h2>
          {cards(shown.loose)}
        </section>
      )}
      <div role="status" aria-live="polite">
        {line !== null && <p className="muted">{line}</p>}
        {gaveUp && <p className="msg warn">{c.gaveUp}</p>}
      </div>
      <Errors state={state} onOpen={onOpen} />
      <div className="actions" ref={stopRow}>
        {answers !== null && (
          <Button closed={stopping === answers} onClick={() => controller.stop(answers)}>
            {stopping === answers ? c.stopping : c.stop}
          </Button>
        )}
        {answers !== null && following === null && (
          <Button
            onClick={() => {
              hold();
              controller.refollow();
            }}
          >
            {c.followAgain}
          </Button>
        )}
        {(readError !== null || (conversation?.run != null && following === null)) && (
          <Button
            onClick={() => {
              hold();
              void controller.read();
            }}
          >
            {c.readAgain}
          </Button>
        )}
      </div>
      <Form onSubmit={send}>
        <label htmlFor={inputId}>{c.inputLabel}</label>
        <textarea
          id={inputId}
          name="message"
          ref={input}
          rows={3}
          value={draft}
          readOnly={sending}
          onChange={(e) => setDraft(e.target.value)}
        />
        <Button
          type="submit"
          className="primary"
          disabled={conversation === null || draft.trim() === ''}
          closed={sending}
        >
          {sending ? c.sending : c.send}
        </Button>
      </Form>
    </section>
  );
}
