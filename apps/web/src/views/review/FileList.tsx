// The files to label: what is here and how far each is, and the form that brings one in.
import type { ReviewEntry } from '@agentic-dasher/shared';
import { type FormEvent, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { FilesController } from '../../review/files.ts';
import { w } from '../../review/words.ts';
import { Button, Form, formatTime, Message, useFocusHeld } from '../../ui.tsx';
import { Progress } from './parts.tsx';

function ImportForm({ controller }: { controller: FilesController }) {
  const { importing, importSaid } = useSyncExternalStore(
    controller.subscribe,
    controller.state,
    controller.state,
  );
  const [handle, setHandle] = useState('');
  const chosen = useRef<HTMLInputElement>(null);
  function send(e: FormEvent) {
    e.preventDefault();
    void controller.bringIn(chosen.current?.files?.[0] ?? null, handle);
  }
  return (
    <Form className="card" onSubmit={send}>
      <h2>{w.importTitle}</h2>
      <label htmlFor="review-import-file">{w.importFile}</label>
      <input
        id="review-import-file"
        ref={chosen}
        type="file"
        accept=".json,application/json"
        aria-describedby="review-import-hint"
      />
      <p id="review-import-hint" className="muted">
        {w.importFileHint}
      </p>
      <label htmlFor="review-import-handle">{w.reviewer}</label>
      <input
        id="review-import-handle"
        type="text"
        autoComplete="off"
        autoCapitalize="none"
        spellCheck={false}
        maxLength={32}
        value={handle}
        aria-describedby="review-handle-hint"
        onChange={(e) => setHandle(e.target.value)}
      />
      <p id="review-handle-hint" className="muted">
        {w.reviewerHint}
      </p>
      <Message kind="error" text={importSaid?.text ?? null} />
      <Button type="submit" className="primary" closed={importing}>
        {importing ? w.importing : w.importGo}
      </Button>
    </Form>
  );
}

function Entry({
  entry,
  controller,
  busy,
  onOpen,
  onPress,
}: {
  entry: ReviewEntry;
  controller: FilesController;
  busy: boolean;
  onOpen: (id: string) => void;
  /** "Delete" is pressed: it goes with its file. */
  onPress: () => void;
}) {
  const { id, run, reviewerId, reviewedAt } = entry;
  return (
    <li className="card">
      <h3>
        {run.id} <span className="badge">{w.split[run.split]}</span>
      </h3>
      <p className="muted">{w.by(reviewerId, formatTime(entry.importedAt))}</p>
      <p className="muted">
        {reviewedAt === null ? w.noAnswerYet : w.lastAnswer(formatTime(reviewedAt))}
      </p>
      <Progress progress={entry.progress} />
      <div className="actions">
        <Button className="primary" aria-label={w.openFileLabel(run.id)} onClick={() => onOpen(id)}>
          {w.openFile}
        </Button>
        {reviewedAt === null && (
          <Button
            closed={busy}
            aria-label={w.removeLabel(run.id)}
            onClick={() => {
              onPress();
              void controller.remove(id, run.id);
            }}
          >
            {w.remove}
          </Button>
        )}
      </div>
    </li>
  );
}

export function FileList({
  controller,
  onOpen,
  onBack,
}: {
  controller: FilesController;
  onOpen: (id: string) => void;
  onBack: () => void;
}) {
  const state = useSyncExternalStore(controller.subscribe, controller.state, controller.state);
  useEffect(() => controller.open(), [controller]);
  const { list, loading, error, removing, said } = state;
  // A file's button goes with it, and "Read the list again" once it did.
  const heading = useRef<HTMLHeadingElement>(null);
  const hold = useFocusHeld(heading);
  return (
    <section className="review">
      <button type="button" onClick={onBack}>
        {w.backToDiagnostics}
      </button>
      <h1>{w.title}</h1>
      <p>{w.intro}</p>
      <p className="msg warn">{w.keepCopy}</p>
      <h2 ref={heading} tabIndex={-1}>
        {w.listTitle}
      </h2>
      <Message kind="error" text={said?.kind === 'error' ? said.text : null} />
      <Message kind="warn" text={said?.kind === 'warn' ? said.text : null} />
      <Message kind="ok" text={said?.kind === 'ok' ? said.text : null} />
      <Message kind="error" text={error} />
      {list === null && loading && <p className="muted">{w.loading}</p>}
      {list !== null && list.entries.length === 0 && <p className="muted">{w.noFiles}</p>}
      <ul className="plain">
        {list?.entries.map((entry) => (
          <Entry
            key={entry.id}
            entry={entry}
            controller={controller}
            busy={removing !== null}
            onOpen={onOpen}
            onPress={hold}
          />
        ))}
        {list?.damaged.map((id) => (
          <li key={id} className="card">
            <p>
              <span className="badge error">{w.damagedTitle}</span> {w.damaged(id)}
            </p>
            <Button
              closed={removing !== null}
              about={id}
              onClick={() => {
                hold();
                void controller.setAside(id);
              }}
            >
              {w.setAside}
            </Button>
          </li>
        ))}
        {list?.unreadable.map(({ id, message }) => (
          <li key={id} className="card">
            <p>
              {id}: {message}
            </p>
          </li>
        ))}
      </ul>
      {(error !== null || (list !== null && list.unreadable.length > 0)) && (
        <Button
          closed={loading}
          onClick={() => {
            hold();
            void controller.load();
          }}
        >
          {w.readListAgain}
        </Button>
      )}
      <ImportForm controller={controller} />
    </section>
  );
}
