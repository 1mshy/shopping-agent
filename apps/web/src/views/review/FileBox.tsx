// The labelled file, for the person to keep and to grade with. It holds what the engine decided about
// every listing, so nothing asks for it but the button here, with a warning while a question is open.
import type { SittingController, SittingState } from '../../review/sitting.ts';
import { isAllGiven } from '../../review/steps.ts';
import { w } from '../../review/words.ts';
import { formatTime, Message } from '../../ui.tsx';

export const FILE_HEADING = 'review-file';

export function FileBox({
  state,
  controller,
}: {
  state: SittingState;
  controller: SittingController;
}) {
  const { sheet, taking, askUnfinished, fileSaid } = state;
  if (sheet === null) return null;
  const { relations, bestOffers } = sheet.progress;
  return (
    <section className="card" aria-labelledby={FILE_HEADING}>
      <h2 id={FILE_HEADING} tabIndex={-1}>
        {w.fileTitle}
      </h2>
      <p>{w.keepCopy}</p>
      <p className="muted">{w.fileHow}</p>
      <p>{w.changed(relations.changed, bestOffers.changed)}</p>
      {sheet.unfinishedExportAt !== null && (
        <p>{w.takenEarly(formatTime(sheet.unfinishedExportAt))}</p>
      )}
      {askUnfinished ? (
        <div className="msg warn" role="alert">
          <p>{isAllGiven(sheet.progress) ? w.unfinishedLeft : w.unfinishedWarn}</p>
          <div className="actions">
            <button type="button" onClick={() => controller.notNow()}>
              {w.notNow}
            </button>
            <button type="button" onClick={() => void controller.download(true)}>
              {w.downloadUnfinished}
            </button>
          </div>
        </div>
      ) : (
        <button type="button" aria-disabled={taking} onClick={() => void controller.download()}>
          {taking ? w.downloading : w.download}
        </button>
      )}
      <Message kind="error" text={fileSaid?.kind === 'error' ? fileSaid.text : null} />
      <Message kind="ok" text={fileSaid?.kind === 'ok' ? fileSaid.text : null} />
    </section>
  );
}
