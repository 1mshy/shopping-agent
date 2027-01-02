// A sitting at one file: the product asked for, the question about it, and the keys (S§5.16). What it
// does is review/sitting.ts's.
import type { ReviewFormat } from '@agentic-dasher/shared';
import { useEffect, useRef, useSyncExternalStore } from 'react';
import { NOTE_FIELD } from '../../review/deps.ts';
import { type Action, actionOf } from '../../review/keys.ts';
import { isFree, type SittingController } from '../../review/sitting.ts';
import { pairOf, valueAt } from '../../review/steps.ts';
import { w } from '../../review/words.ts';
import { Message, useEnterOnce } from '../../ui.tsx';
import { Card, HEADING } from './Card.tsx';
import { FILE_HEADING, FileBox } from './FileBox.tsx';
import { showQuestion, writeOn } from './look.ts';
import { Product } from './Product.tsx';
import { Progress } from './parts.tsx';

/** What a key does: the same as its button. */
export function act(controller: SittingController, action: Action): void {
  switch (action.do) {
    case 'answer':
      void controller.answer(action.value);
      break;
    case 'open':
      controller.openPage();
      break;
    case 'undo':
      void controller.undo();
      break;
    case 'change':
      controller.change();
      break;
    case 'back':
      controller.back();
      break;
    case 'on':
      controller.on();
      break;
    case 'blank':
      void controller.leaveBlank();
      break;
  }
}

function Keys({
  controller,
  on,
  format,
}: {
  controller: SittingController;
  on: boolean;
  format: ReviewFormat;
}) {
  const all = format === 6 ? [...w.keys, w.keyBlank] : w.keys;
  return (
    <details className="review-keys">
      <summary>{w.keysTitle}</summary>
      <label className="inline">
        <input
          type="checkbox"
          checked={on}
          onChange={(e) => controller.setKeys(e.target.checked)}
        />
        {w.keysOn}
      </label>
      <dl className="facts">
        {all.map(([key, does]) => (
          <div key={key} className="fact">
            <dt>
              <kbd>{key}</kbd>
            </dt>
            <dd>{does}</dd>
          </div>
        ))}
      </dl>
    </details>
  );
}

export function Sitting({
  controller,
  onBack,
}: {
  controller: SittingController;
  onBack: () => void;
}) {
  const state = useSyncExternalStore(controller.subscribe, controller.state, controller.state);
  const { sheet, at, said, notes, keys } = state;
  // Its buttons are plain ones, and some keep the focus: an answer that is refused, the file.
  const enterOnce = useEnterOnce();

  useEffect(() => controller.open(), [controller]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const now = controller.state();
      if (now.sheet === null || !now.keys) return;
      const action = actionOf(e, now.at?.question ?? null);
      if (action === null) return;
      e.preventDefault();
      act(controller, action);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [controller]);

  // Another question, or something in its place, is up: the focus goes to its heading, also from a
  // button that is gone with what it did, as the ones that ask for a change and take an answer back
  // are. A note that is to be written now has it in its place, and one that has it keeps it.
  const { doubt, conflict, unlocked, leaving } = state;
  const isGiven = sheet !== null && at !== null && (valueAt(sheet, at) ?? null) !== null;
  const closed = [doubt !== null, conflict !== null, unlocked, leaving !== null, isGiven].join();
  const place = `${at?.question} ${at?.id}`;
  const up = sheet && `${place} ${closed}`;
  const product = at?.pairId ?? null;
  const shown = useRef<{ product: string | null; place: string | null }>({
    product: null,
    place: null,
  });
  useEffect(() => {
    if (up === null) return;
    const note = document.getElementById(NOTE_FIELD) as HTMLTextAreaElement | null;
    const { product: before, place: was } = shown.current;
    shown.current = { product, place };
    // While a note is being written only the person changes the question.
    if (place === was && note !== null && note === document.activeElement) return;
    if (note !== null && controller.state().toNote) writeOn(note);
    else showQuestion(document.getElementById(HEADING), product !== null && product !== before);
  }, [up, place, product, controller]);
  // The button for the file and the warning take each other's place, and the focus with them.
  const { askUnfinished } = state;
  const asked = useRef(false);
  useEffect(() => {
    if (asked.current !== askUnfinished) document.getElementById(FILE_HEADING)?.focus();
    asked.current = askUnfinished;
  }, [askUnfinished]);

  const back = (
    <button type="button" onClick={onBack}>
      {w.back}
    </button>
  );
  if (sheet === null) {
    return (
      <section className="review">
        {back}
        <h1>{w.title}</h1>
        <Message kind="error" text={state.loadError} />
        {state.loading && <p className="muted">{w.loading}</p>}
        {state.loadError !== null && (
          <button type="button" onClick={() => void controller.load()}>
            {w.readAgain}
          </button>
        )}
      </section>
    );
  }
  const pair = at === null ? undefined : pairOf(sheet, at.pairId);
  const unsaved = Object.keys(notes).length;
  const free = isFree(state);
  return (
    <section className="review review-sitting" {...enterOnce}>
      {back}
      <h1>
        {w.title}: {sheet.run.id}
      </h1>
      <Progress progress={sheet.progress} />
      <div className="review-desk">
        {pair !== undefined && <Product pair={pair} />}
        <div>
          <Card state={state} controller={controller} />
          <div className="review-said">
            <Message
              kind="ok"
              text={state.saving ? w.saving : said?.kind === 'ok' ? said.text : null}
            />
            <Message kind="warn" text={said?.kind === 'warn' ? said.text : null} />
            <Message kind="error" text={said?.kind === 'error' ? said.text : null} />
          </div>
          {/* biome-ignore lint/a11y/useSemanticElements: buttons that belong together, and no form. */}
          <div className="actions" role="group" aria-label={w.moveLabel}>
            <button type="button" aria-disabled={!free} onClick={() => controller.back()}>
              {keys && <kbd>←</kbd>} {w.prev}
            </button>
            <button type="button" aria-disabled={!free} onClick={() => controller.on()}>
              {keys && <kbd>→</kbd>} {w.next}
            </button>
            <button type="button" aria-disabled={!free} onClick={() => void controller.undo()}>
              {keys && <kbd>Z</kbd>} {w.undo}
            </button>
          </div>
          {unsaved > 0 && <p className="msg warn">{w.notesUnsaved(unsaved)}</p>}
        </div>
      </div>
      <Keys controller={controller} on={keys} format={sheet.formatVersion} />
      <FileBox state={state} controller={controller} />
    </section>
  );
}
