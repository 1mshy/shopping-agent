// One search on the results board (S§5.12): its progress, followed live from the SSE stream, then
// its result. The run is read when the board opens and again when its stream ends or is given up;
// when the source is closed is search/follow.ts's decision (S§5.6 "Progress stream").
import type {
  CancelSearchResponse,
  CreateWatchResponse,
  SearchRunResponse,
  StartSearchResponse,
} from '@agentic-dasher/shared';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiFailure, describeFailure, openEventStream, request, streamStatus } from '../../http.ts';
import { buildBoard, errorText } from '../../search/board.ts';
import { afterCancel, afterStreamError, canFollowAgain, latestOnly } from '../../search/follow.ts';
import { applyMessage, EMPTY_LIVE, type LiveState } from '../../search/live.ts';
import { t, type Worded } from '../../strings.ts';
import { formatTime, Message, WordedText } from '../../ui.tsx';
import { Chip, CoverageStrip, HeadlineCard, RowCard } from './parts.tsx';

const s = t.search;
const KINDS = ['block', 'patch', 'end'] as const;

/** A refusal or a network failure in words (S§5.12: a code is shown in words). */
export function failureWords(err: unknown): Worded {
  return err instanceof ApiFailure ? errorText(err.code) : errorText('network');
}

function useSearchRun(id: number) {
  const [live, setLive] = useState<LiveState>(EMPTY_LIVE);
  const [run, setRun] = useState<SearchRunResponse | null>(null);
  const [error, setError] = useState<Worded | null>(null);
  const [notFound, setNotFound] = useState(false);
  const [readFailed, setReadFailed] = useState(false);
  const [following, setFollowing] = useState(true);
  const [gaveUp, setGaveUp] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const liveRef = useRef<LiveState>(EMPTY_LIVE);
  const readsRef = useRef(latestOnly());

  /** Reads the run; an answer older than one already applied is dropped. */
  const readRun = useCallback(async () => {
    const n = readsRef.current.issue();
    try {
      const r = await request<SearchRunResponse>('GET', `/search/${id}`);
      if (readsRef.current.apply(n)) {
        setRun(r);
        setReadFailed(false);
      }
    } catch (err) {
      if (err instanceof ApiFailure && err.code === 'not_found') setNotFound(true);
      setError(failureWords(err));
      setReadFailed(true);
    }
  }, [id]);

  // Read once when the board opens: its status, its input and whether it exists.
  useEffect(() => {
    void readRun();
  }, [readRun]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `attempt` re-opens the stream.
  useEffect(() => {
    let stopped = false;
    let errorsInRow = 0;
    // A view that stopped on a message it could not apply starts over from the log's beginning.
    if (liveRef.current.broken !== null) {
      liveRef.current = EMPTY_LIVE;
      setLive(EMPTY_LIVE);
    }
    const eventsPath = () => `/search/${id}/events?after=${liveRef.current.lastSeq}`;
    setFollowing(true);
    setGaveUp(false);
    const stop = () => {
      if (stopped) return;
      stopped = true;
      stream.close();
      setFollowing(false);
    };
    // Closed only on `end`, a refused message, unmount, a refused reconnect or too many errors
    // in a row (search/follow.ts); otherwise the browser reconnects with Last-Event-ID.
    const stream = openEventStream(
      eventsPath(),
      KINDS,
      (message) => {
        if (stopped) return;
        errorsInRow = 0;
        const next = applyMessage(liveRef.current, message);
        liveRef.current = next;
        setLive(next);
        if (next.end !== null || next.broken !== null) {
          stop();
          void readRun();
        }
      },
      (closed) => {
        if (stopped) return;
        const step = afterStreamError(errorsInRow, closed);
        errorsInRow = step.errorsInRow;
        if (step.close === null) return;
        stop();
        if (step.close === 'gave_up') setGaveUp(true);
        void readRun();
        if (step.close === 'refused') {
          void streamStatus(eventsPath()).then((status) => {
            if (status === 429) setError(errorText('too_many_streams'));
          });
        }
      },
    );
    return () => {
      stopped = true;
      stream.close();
    };
  }, [id, attempt, readRun]);

  return {
    live,
    run,
    setRun,
    readRun,
    error,
    setError,
    notFound,
    readFailed,
    following,
    gaveUp,
    refollow: () => setAttempt((n) => n + 1),
  };
}

export function RunView({
  id,
  onOpen,
  onBack,
  onMarketNotSet,
}: {
  id: number;
  onOpen: (id: number) => void;
  onBack: () => void;
  onMarketNotSet: () => void;
}) {
  const {
    live,
    run,
    setRun,
    readRun,
    error,
    setError,
    notFound,
    readFailed,
    following,
    gaveUp,
    refollow,
  } = useSearchRun(id);
  const [nowMs, setNowMs] = useState(Date.now);
  const [busyWith, setBusyWith] = useState<'cancel' | 'other' | null>(null);
  const busy = busyWith !== null;
  const [notice, setNotice] = useState<string | null>(null);
  const resultsRef = useRef<HTMLHeadingElement>(null);
  const board = buildBoard({ live, run, nowMs, time: formatTime });

  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);

  // When the result replaces the progress view (the Cancel button goes), focus its heading.
  useEffect(() => {
    if (board.phase === 'ended' && document.activeElement === document.body) {
      resultsRef.current?.focus();
    }
  }, [board.phase]);

  async function act(
    action: () => Promise<void>,
    what: 'cancel' | 'other' = 'other',
    words: (err: unknown) => Worded = failureWords,
  ) {
    setBusyWith(what);
    setError(null);
    setNotice(null);
    try {
      await action();
    } catch (err) {
      setError(words(err));
      if (err instanceof ApiFailure && err.code === 'market_not_set') onMarketNotSet();
    } finally {
      setBusyWith(null);
    }
  }

  const cancel = () =>
    act(async () => {
      const res = await request<CancelSearchResponse>('POST', `/search/${id}/cancel`, {});
      setRun((r) => afterCancel(r, res));
      if (!following) void readRun();
    }, 'cancel');
  const refine = (attribute: string, value: string) =>
    act(async () => {
      const res = await request<StartSearchResponse>('POST', `/search/${id}/refine`, {
        attribute,
        value,
      });
      onOpen(res.searchRunId);
    });
  const watch = (url: string) =>
    act(
      async () => {
        const res = await request<CreateWatchResponse>('POST', '/watches', { input: url });
        setNotice(res.created ? s.watchAdded : s.watchExists);
      },
      'other',
      // The watch intake's own words, as the watches view shows them.
      (err) =>
        err instanceof ApiFailure && err.code === 'market_not_set'
          ? { text: t.marketNotSet, code: null }
          : { text: describeFailure(err), code: null },
    );

  const running = board.phase !== 'ended';
  const hasResult = board.groups.length > 0 || board.apart.length > 0;
  const back = (
    <button type="button" onClick={onBack}>
      {s.backToRecent}
    </button>
  );
  // A run that does not exist (or is another profile's) is that sentence alone.
  if (notFound) {
    return (
      <section>
        {back}
        <p role="alert" className="msg error">
          {errorText('not_found').text}
        </p>
      </section>
    );
  }
  const followAgain = canFollowAgain({ following, live, run });
  const detailsMissing = gaveUp || (followAgain && run?.result?.kind === 'ranked');
  return (
    <section>
      {back}
      <h1>{run?.input ?? s.title}</h1>
      {board.status !== null && (
        <p className="muted">
          <WordedText value={board.status} />
          {board.refines !== null && ` · ${s.refines(board.refines)}`}
        </p>
      )}
      <div role="status" aria-live="polite">
        <p>{board.progress}</p>
      </div>
      <div role="alert">
        {error !== null && (
          <p className="msg error">
            <WordedText value={error} />
          </p>
        )}
      </div>
      <Message kind="ok" text={notice} />
      {board.notes.map((n) => (
        <p key={n} className="msg warn">
          {n}
        </p>
      ))}
      {detailsMissing && <p className="msg warn">{s.detailsMissing}</p>}
      <div className="actions">
        {running && (
          <button type="button" disabled={busy} onClick={cancel}>
            {busyWith === 'cancel' ? s.cancelling : s.cancel}
          </button>
        )}
        {followAgain && (
          <button type="button" onClick={refollow}>
            {s.followAgain}
          </button>
        )}
        {readFailed && (
          <button type="button" onClick={() => void readRun()}>
            {s.rereadRun}
          </button>
        )}
        <button type="button" disabled aria-describedby="dig-deeper-note">
          {s.digDeeper}
        </button>
      </div>
      <p id="dig-deeper-note" className="muted">
        {s.digDeeperLater}
      </p>
      {board.failure !== null && (
        <p className="msg error">
          <WordedText value={board.failure} />
        </p>
      )}
      {board.queries.length > 0 && (
        <p className="muted">
          {s.queries}: {board.queries.join(' · ')}
        </p>
      )}
      {board.summary !== null && (
        <section className="card">
          <h2>{s.summaryTitle}</h2>
          <p>{board.summary}</p>
        </section>
      )}
      {board.chip !== null && (
        <Chip
          chip={board.chip}
          busy={busy}
          onPick={(v) => refine(board.chip?.attribute ?? '', v)}
        />
      )}
      {board.phase === 'ended' && (
        <h2 ref={resultsRef} tabIndex={-1}>
          {s.resultsTitle}
        </h2>
      )}
      {board.headline !== null && <HeadlineCard headline={board.headline} />}
      {board.noHeadline !== null && (
        <p className="msg warn">
          <WordedText value={board.noHeadline} />
        </p>
      )}
      {board.groups.map((g) => (
        <section key={g.key}>
          <h2>{g.title}</h2>
          {g.rows.map((r) => (
            <RowCard key={r.listingId} row={r} busy={busy} onWatch={watch} />
          ))}
        </section>
      ))}
      {board.apart.length > 0 && (
        <section>
          <h2>{s.apartTitle}</h2>
          {board.apart.map((r) => (
            <RowCard key={r.listingId} row={r} busy={busy} onWatch={watch} />
          ))}
        </section>
      )}
      {!hasResult && board.found.length > 0 && (
        <section>
          <h2>{s.foundTitle}</h2>
          {board.found.map((r) => (
            <RowCard key={r.listingId} row={r} busy={busy} onWatch={watch} />
          ))}
        </section>
      )}
      {board.coverage !== null && <CoverageStrip items={board.coverage} />}
      {board.reads.length > 0 && (
        <details open={running}>
          <summary>{s.readsTitle(board.reads.length)}</summary>
          <ul className="plain reads">
            {board.reads.map((r) => (
              <li key={r.key}>
                {r.host}: <WordedText value={r.state} />
                {r.price !== null && ` · ${r.price}`}
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}
