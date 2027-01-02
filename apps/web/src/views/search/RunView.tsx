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
import {
  afterStreamError,
  cancelAnswered,
  cancelSent,
  canFollowAgain,
  issueRead,
  monotonicMs,
  NO_ERRORS,
  NO_READS,
  type Reads,
  readAfterCancel,
  readAnswered,
} from '../../search/follow.ts';
import { applyMessage, EMPTY_LIVE, type LiveState } from '../../search/live.ts';
import { t, type Worded } from '../../strings.ts';
import { Button, formatTime, SearchNamed, useFocusHeld, WordedText } from '../../ui.tsx';
import { Chip, CoverageStrip, HeadlineCard, RowCard, type WatchSaid } from './parts.tsx';

const s = t.search;
const KINDS = ['block', 'patch', 'end'] as const;

/** A refusal or a network failure in words (S§5.12: a code is shown in words). */
export function failureWords(err: unknown): Worded {
  return err instanceof ApiFailure ? errorText(err.code) : errorText('network');
}

function useSearchRun(id: number) {
  const [live, setLive] = useState<LiveState>(EMPTY_LIVE);
  const [reads, setReads] = useState<Reads>(NO_READS);
  // The stream's own error (a refused reconnect: too many streams), kept apart from the reads'.
  const [streamError, setStreamError] = useState<Worded | null>(null);
  const [following, setFollowing] = useState(true);
  const [gaveUp, setGaveUp] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const liveRef = useRef<LiveState>(EMPTY_LIVE);
  const readsRef = useRef<Reads>(NO_READS);
  const commitReads = useCallback((next: Reads) => {
    readsRef.current = next;
    setReads(next);
  }, []);

  /** Reads the run; an answer, success or failure, older than one already applied is dropped. */
  const readRun = useCallback(async () => {
    commitReads(issueRead(readsRef.current));
    const n = readsRef.current.issued;
    try {
      const r = await request<SearchRunResponse>('GET', `/search/${id}`);
      commitReads(readAnswered(readsRef.current, n, { ok: true, run: r }));
    } catch (err) {
      const notFound = err instanceof ApiFailure && err.code === 'not_found';
      commitReads(
        readAnswered(readsRef.current, n, { ok: false, error: failureWords(err), notFound }),
      );
    }
  }, [id, commitReads]);

  /** A cancel is sent: it is numbered now, like a read, before its request goes. */
  const cancelSending = useCallback(() => {
    commitReads(cancelSent(readsRef.current));
    return readsRef.current.issued;
  }, [commitReads]);

  /**
   * The cancel's answer: its status is applied only if no later read has been; whether to read
   * the run again is search/follow.ts's `readAfterCancel`, given the live ref at answer time.
   */
  const cancelled = useCallback(
    (n: number, res: CancelSearchResponse, followedWhenSent: boolean) => {
      commitReads(cancelAnswered(readsRef.current, n, res));
      if (readAfterCancel({ followedWhenSent, live: liveRef.current, res })) void readRun();
    },
    [commitReads, readRun],
  );

  // Read once when the board opens: its status, its input and whether it exists.
  useEffect(() => {
    void readRun();
  }, [readRun]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `attempt` re-opens the stream.
  useEffect(() => {
    let stopped = false;
    let disposed = false;
    let errors = NO_ERRORS;
    // A view that stopped on a message it could not apply starts over from the log's beginning.
    if (liveRef.current.broken !== null) {
      liveRef.current = EMPTY_LIVE;
      setLive(EMPTY_LIVE);
    }
    const eventsPath = () => `/search/${id}/events?after=${liveRef.current.lastSeq}`;
    setFollowing(true);
    setGaveUp(false);
    // Opening a source clears the stream's own error (an old 429); a read's failure stays.
    setStreamError(null);
    const stop = () => {
      if (stopped) return;
      stopped = true;
      stream.close();
      setFollowing(false);
    };
    // Closed only on `end`, unmount, a refused reconnect or errors in a row
    // past search/follow.ts's limits; otherwise the browser reconnects with Last-Event-ID.
    const stream = openEventStream(
      eventsPath(),
      KINDS,
      (message) => {
        if (stopped) return;
        errors = NO_ERRORS;
        const wasBroken = liveRef.current.broken !== null;
        const next = applyMessage(liveRef.current, message);
        liveRef.current = next;
        setLive(next);
        const over = next.end !== null || message.event === 'end';
        if (over) stop();
        // No longer followed, but still heard for its `end`: only the server knows when that is.
        else if (next.broken !== null) setFollowing(false);
        if (over || (next.broken !== null && !wasBroken)) void readRun();
      },
      (closed) => {
        if (stopped) return;
        const step = afterStreamError(errors, closed, monotonicMs());
        errors = step.row;
        if (step.close === null) return;
        stop();
        if (step.close === 'gave_up') setGaveUp(true);
        void readRun();
        if (step.close === 'refused') {
          void streamStatus(eventsPath()).then((status) => {
            if (status === 429 && !disposed) setStreamError(errorText('too_many_streams'));
          });
        }
      },
    );
    return () => {
      stopped = true;
      disposed = true;
      stream.close();
    };
  }, [id, attempt, readRun]);

  return {
    live,
    run: reads.run,
    readRun,
    cancelSending,
    cancelled,
    readError: reads.error,
    streamError,
    notFound: reads.notFound,
    readFailed: reads.error !== null,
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
    readRun,
    cancelSending,
    cancelled,
    readError,
    streamError,
    notFound,
    readFailed,
    following,
    gaveUp,
    refollow,
  } = useSearchRun(id);
  // An action's refusal (cancel, refine); a watch's answer stands at its row. The read's and the stream's errors are apart.
  const [failed, setFailed] = useState<{ cancel: boolean; words: Worded } | null>(null);
  const [nowMs, setNowMs] = useState(Date.now);
  const [busyWith, setBusyWith] = useState<'cancel' | 'other' | null>(null);
  const busy = busyWith !== null;
  /** What each row's "Watch this" was answered, by listing. */
  const [said, setSaid] = useState<ReadonlyMap<number, WatchSaid>>(new Map());
  const resultsRef = useRef<HTMLHeadingElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  // For "Follow the search again" and "Read the search again", which go once they did that.
  const hold = useFocusHeld(headingRef);
  const board = buildBoard({ live, run, nowMs, time: formatTime, following });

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
    setFailed(null);
    try {
      await action();
    } catch (err) {
      setFailed({ cancel: what === 'cancel', words: failureWords(err) });
      if (err instanceof ApiFailure && err.code === 'market_not_set') onMarketNotSet();
    } finally {
      setBusyWith(null);
    }
  }

  const cancel = () =>
    act(async () => {
      const n = cancelSending();
      const res = await request<CancelSearchResponse>('POST', `/search/${id}/cancel`, {});
      cancelled(n, res, following);
    }, 'cancel');
  const refine = (attribute: string, value: string) =>
    act(async () => {
      const res = await request<StartSearchResponse>('POST', `/search/${id}/refine`, {
        attribute,
        value,
      });
      onOpen(res.searchRunId);
    });
  /**
   * The answer stands at the row pressed until that row is pressed again. Nothing else goes at a
   * press, not another row's answer nor an error above: every button stays where it is.
   */
  async function watch(listingId: number, url: string) {
    const say = (answer: WatchSaid | null) =>
      setSaid((all) => {
        const next = new Map(all);
        if (answer === null) next.delete(listingId);
        else next.set(listingId, answer);
        return next;
      });
    setBusyWith('other');
    say(null);
    try {
      const res = await request<CreateWatchResponse>('POST', '/watches', { input: url });
      say({ kind: 'ok', text: res.created ? s.watchAdded : s.watchExists });
    } catch (err) {
      // The watch intake's own words, as the watches view shows them.
      const noMarket = err instanceof ApiFailure && err.code === 'market_not_set';
      say({ kind: 'error', text: noMarket ? t.marketNotSet : describeFailure(err) });
      if (noMarket) onMarketNotSet();
    } finally {
      setBusyWith(null);
    }
  }

  const running = board.phase !== 'ended';
  // A cancel that failed is over with the search it was for.
  const error = failed === null || (failed.cancel && !running) ? null : failed.words;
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
      <h1 ref={headingRef} tabIndex={-1}>
        {s.runTitle(id, run?.input ?? null)}
      </h1>
      {board.status !== null && (
        <p className="muted">
          <WordedText value={board.status} />
          {board.refines !== null && (
            <>
              {' · '}
              <SearchNamed id={board.refines} parts={s.refines(board.refines)} />
            </>
          )}
        </p>
      )}
      <div role="status" aria-live="polite">
        <p>{board.progress}</p>
      </div>
      <div role="alert">
        {(
          [
            ['read', readError],
            ['stream', streamError],
            ['action', error],
          ] as const
        ).map(
          ([key, e]) =>
            e !== null && (
              <p key={key} className="msg error">
                <WordedText value={e} />
              </p>
            ),
        )}
      </div>
      {board.notes.map((n) => (
        <p key={n} className="msg warn">
          {n}
        </p>
      ))}
      {detailsMissing && <p className="msg warn">{s.detailsMissing}</p>}
      <div className="actions">
        {running && (
          <Button closed={busy} onClick={cancel}>
            {busyWith === 'cancel' ? s.cancelling : s.cancel}
          </Button>
        )}
        {followAgain && (
          <Button
            onClick={() => {
              hold();
              refollow();
            }}
          >
            {s.followAgain}
          </Button>
        )}
        {readFailed && (
          <Button
            onClick={() => {
              hold();
              void readRun();
            }}
          >
            {s.rereadRun}
          </Button>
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
            <RowCard
              key={r.listingId}
              row={r}
              busy={busy}
              onWatch={watch}
              said={said.get(r.listingId) ?? null}
            />
          ))}
        </section>
      ))}
      {board.apart.length > 0 && (
        <section>
          <h2>{s.apartTitle}</h2>
          {board.apart.map((r) => (
            <RowCard
              key={r.listingId}
              row={r}
              busy={busy}
              onWatch={watch}
              said={said.get(r.listingId) ?? null}
            />
          ))}
        </section>
      )}
      {!hasResult && board.found.length > 0 && (
        <section>
          <h2>{s.foundTitle}</h2>
          {board.found.map((r) => (
            <RowCard
              key={r.listingId}
              row={r}
              busy={busy}
              onWatch={watch}
              said={said.get(r.listingId) ?? null}
            />
          ))}
        </section>
      )}
      {board.coverage !== null && <CoverageStrip items={board.coverage} />}
      {board.reads.length > 0 && (
        <details open={running}>
          <summary>{board.readsTitle}</summary>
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
