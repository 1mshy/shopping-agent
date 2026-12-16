// One search on the results board (S§5.12): its progress, followed live from the SSE stream, then
// its result. The source is closed on `end`; an error or a close without `end` reads the run's
// state (GET /api/search/:id): a run that has ended is shown from its stored result, one still
// running or queued lets the browser reconnect (S§5.6 "Progress stream").
import type {
  CancelSearchResponse,
  CreateWatchResponse,
  SearchRunResponse,
  StartSearchResponse,
} from '@agentic-dasher/shared';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiFailure, openEventStream, request, streamStatus } from '../../http.ts';
import { buildBoard, errorText } from '../../search/board.ts';
import { applyMessage, EMPTY_LIVE, type LiveState } from '../../search/live.ts';
import { t, type Worded } from '../../strings.ts';
import { formatTime, Message, WordedText } from '../../ui.tsx';
import { Chip, CoverageStrip, HeadlineCard, RowCard } from './parts.tsx';

const s = t.search;
const ENDED: ReadonlySet<string> = new Set(['completed', 'cancelled', 'failed']);
const KINDS = ['block', 'patch', 'end'] as const;

/** A refusal or a network failure in words (S§5.12: a code is shown in words). */
export function failureWords(err: unknown): Worded {
  return err instanceof ApiFailure ? errorText(err.code) : errorText('network');
}

function useSearchRun(id: number) {
  const [live, setLive] = useState<LiveState>(EMPTY_LIVE);
  const [run, setRun] = useState<SearchRunResponse | null>(null);
  const [error, setError] = useState<Worded | null>(null);
  const [following, setFollowing] = useState(true);
  const [attempt, setAttempt] = useState(0);
  const liveRef = useRef<LiveState>(EMPTY_LIVE);

  const readRun = useCallback(async () => {
    try {
      const r = await request<SearchRunResponse>('GET', `/search/${id}`);
      setRun(r);
      return r;
    } catch (err) {
      setError(failureWords(err));
      return null;
    }
  }, [id]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `attempt` re-opens the stream.
  useEffect(() => {
    let stopped = false;
    // A view that stopped on a message it could not apply starts over from the log's beginning.
    if (liveRef.current.broken !== null) {
      liveRef.current = EMPTY_LIVE;
      setLive(EMPTY_LIVE);
    }
    // A re-follow resumes after what is held; the browser's own reconnects send Last-Event-ID.
    const path = `/search/${id}/events?after=${liveRef.current.lastSeq}`;
    setFollowing(true);
    setError(null);
    const stop = () => {
      if (stopped) return;
      stopped = true;
      stream.close();
      setFollowing(false);
    };
    const stream = openEventStream(
      path,
      KINDS,
      (message) => {
        if (stopped) return;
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
        void (async () => {
          const r = await readRun();
          if (stopped) return;
          // Ended (or unreadable): its stored state is what is shown. A 204 closes the source too.
          if (r === null || ENDED.has(r.status)) return stop();
          if (!closed) return; // still running: the browser reconnects with Last-Event-ID
          stop();
          const status = await streamStatus(path);
          if (status === 429) setError(errorText('too_many_streams'));
        })();
      },
    );
    return () => {
      stopped = true;
      stream.close();
    };
  }, [id, attempt, readRun]);

  return { live, run, error, setError, following, refollow: () => setAttempt((n) => n + 1) };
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
  const { live, run, error, setError, following, refollow } = useSearchRun(id);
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

  async function act(action: () => Promise<void>, what: 'cancel' | 'other' = 'other') {
    setBusyWith(what);
    setError(null);
    setNotice(null);
    try {
      await action();
    } catch (err) {
      setError(failureWords(err));
      if (err instanceof ApiFailure && err.code === 'market_not_set') onMarketNotSet();
    } finally {
      setBusyWith(null);
    }
  }

  const cancel = () =>
    act(async () => {
      await request<CancelSearchResponse>('POST', `/search/${id}/cancel`, {});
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
    act(async () => {
      const res = await request<CreateWatchResponse>('POST', '/watches', { input: url });
      setNotice(res.created ? s.watchAdded : s.watchExists);
    });

  const running = board.phase !== 'ended';
  const hasResult = board.groups.length > 0 || board.apart.length > 0;
  return (
    <section>
      <button type="button" onClick={onBack}>
        {s.backToRecent}
      </button>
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
      <div className="actions">
        {running && (
          <button type="button" disabled={busy} onClick={cancel}>
            {busyWith === 'cancel' ? s.cancelling : s.cancel}
          </button>
        )}
        {running && !following && (
          <button type="button" onClick={refollow}>
            {s.followAgain}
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
