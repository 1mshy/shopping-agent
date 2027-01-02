// The profile's conversations (S§5.7 "Chat run"): start one, open one, delete one.
import { useEffect, useRef, useSyncExternalStore } from 'react';
import { type ListController, previewText } from '../../chat/list.ts';
import { drawable } from '../../chat/visible.ts';
import { nameAmong } from '../../names.ts';
import { t } from '../../strings.ts';
import { Button, formatTime, LoadMore, Message, useFocusHeld, WordedText } from '../../ui.tsx';
import { Theirs } from './Reply.tsx';

const c = t.chat;

/** Starts a conversation and opens it; what went wrong is the list controller's `error`. */
export function StartButton({
  controller,
  onOpen,
}: {
  controller: ListController;
  onOpen: (id: number) => void;
}) {
  const { starting } = useSyncExternalStore(
    controller.subscribe,
    controller.state,
    controller.state,
  );
  return (
    <Button className="primary" closed={starting} onClick={() => controller.start(onOpen)}>
      {starting ? c.starting : c.start}
    </Button>
  );
}

export function ListError({ controller }: { controller: ListController }) {
  const { error } = useSyncExternalStore(controller.subscribe, controller.state, controller.state);
  return (
    <div role="alert">
      {error !== null && (
        <p className="msg error">
          <WordedText value={error} />
        </p>
      )}
    </div>
  );
}

export function ConversationList({
  controller,
  onOpen,
}: {
  controller: ListController;
  onOpen: (id: number) => void;
}) {
  const { items, next, loading, removing, removed, error } = useSyncExternalStore(
    controller.subscribe,
    controller.state,
    controller.state,
  );
  // A conversation's button goes with it, and "Try again" once it did.
  const heading = useRef<HTMLHeadingElement>(null);
  const hold = useFocusHeld(heading);

  useEffect(() => {
    void controller.load();
  }, [controller]);

  return (
    <section className="chat">
      <h1>{c.title}</h1>
      <p className="muted">{c.intro}</p>
      <StartButton controller={controller} onOpen={onOpen} />
      <ListError controller={controller} />
      <Message kind="ok" text={removed ? c.removed : null} />
      <h2 ref={heading} tabIndex={-1}>
        {c.listTitle}
      </h2>
      {items === null && loading && <p className="muted">{t.loading}</p>}
      {items === null && error !== null && (
        <Button
          onClick={() => {
            hold();
            void controller.load();
          }}
        >
          {t.retry}
        </Button>
      )}
      {items?.length === 0 && next === null && <p className="muted">{c.noConversations}</p>}
      <ul className="plain">
        {items?.map((item) => {
          const preview = previewText(item);
          const words = drawable(preview);
          const name = nameAmong(item, items, (x) => [
            drawable(previewText(x)),
            formatTime(x.createdAt),
          ]);
          return (
            <li key={item.id} className="card">
              <button
                type="button"
                className="link"
                aria-label={name === words ? undefined : name}
                onClick={() => onOpen(item.id)}
              >
                <Theirs text={preview} />
              </button>
              <p className="muted">{formatTime(item.createdAt)}</p>
              <div className="actions">
                <Button
                  aria-label={c.removeLabel(name)}
                  closed={removing !== null}
                  onClick={() => {
                    hold();
                    void controller.remove(item.id);
                  }}
                >
                  {c.remove}
                </Button>
              </div>
            </li>
          );
        })}
      </ul>
      <LoadMore more={next !== null} closed={loading} onLoad={() => controller.load(true)} />
    </section>
  );
}
