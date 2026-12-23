// The profile's conversations (S§5.7 "Chat run"): start one, open one, delete one.
import { useEffect, useRef, useSyncExternalStore } from 'react';
import { type ListController, previewText } from '../../chat/list.ts';
import { t } from '../../strings.ts';
import { formatTime, WordedText } from '../../ui.tsx';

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
  async function start() {
    const id = await controller.create();
    if (id !== null) onOpen(id);
  }
  return (
    <button type="button" className="primary" disabled={starting} onClick={start}>
      {starting ? c.starting : c.start}
    </button>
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
  const { items, next, loading, removing, error } = useSyncExternalStore(
    controller.subscribe,
    controller.state,
    controller.state,
  );
  const heading = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    void controller.load();
  }, [controller]);

  async function remove(id: number) {
    if (!window.confirm(c.confirmRemove)) return;
    await controller.remove(id);
    // The button pressed went with its conversation.
    if (document.activeElement === document.body) heading.current?.focus();
  }

  return (
    <section className="chat">
      <h1>{c.title}</h1>
      <p className="muted">{c.intro}</p>
      <StartButton controller={controller} onOpen={onOpen} />
      <ListError controller={controller} />
      <h2 ref={heading} tabIndex={-1}>
        {c.listTitle}
      </h2>
      {items === null && loading && <p className="muted">{t.loading}</p>}
      {items === null && error !== null && (
        <button type="button" onClick={() => controller.load()}>
          {t.retry}
        </button>
      )}
      {items?.length === 0 && next === null && <p className="muted">{c.noConversations}</p>}
      <ul className="plain">
        {items?.map((item) => {
          const preview = previewText(item);
          return (
            <li key={item.id} className="card">
              <button type="button" className="link" onClick={() => onOpen(item.id)}>
                <bdi>{preview}</bdi>
              </button>
              <p className="muted">{formatTime(item.createdAt)}</p>
              <div className="actions">
                <button
                  type="button"
                  aria-label={c.removeLabel(preview)}
                  disabled={removing !== null}
                  onClick={() => remove(item.id)}
                >
                  {c.remove}
                </button>
              </div>
            </li>
          );
        })}
      </ul>
      {next !== null && (
        <button type="button" disabled={loading} onClick={() => controller.load(true)}>
          {t.loadMore}
        </button>
      )}
    </section>
  );
}
