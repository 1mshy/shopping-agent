// The Search tab (S§5.12): the input box and the recent searches, newest first, by pages.
import type { SearchListPage, StartSearchResponse } from '@agentic-dasher/shared';
import { type FormEvent, useCallback, useEffect, useRef, useState } from 'react';
import { ApiFailure, request } from '../../http.ts';
import { recentItem } from '../../search/board.ts';
import { t, type Worded } from '../../strings.ts';
import { formatTime, WordedText } from '../../ui.tsx';
import { failureWords } from './RunView.tsx';

const s = t.search;

export function SearchView({
  onOpen,
  onMarketNotSet,
}: {
  onOpen: (id: number) => void;
  onMarketNotSet: () => void;
}) {
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Worded | null>(null);
  const [recent, setRecent] = useState<SearchListPage | null>(null);

  const loading = useRef(false);

  const load = useCallback(async (before: number | null) => {
    // "Load more" ignores a second click while a page is on its way.
    if (loading.current) return;
    loading.current = true;
    try {
      const page = await request<SearchListPage>(
        'GET',
        `/search${before === null ? '' : `?before=${before}`}`,
      );
      setRecent((held) =>
        before === null || held === null
          ? page
          : { ...page, items: [...held.items, ...page.items] },
      );
    } catch (err) {
      setError(failureWords(err));
    } finally {
      loading.current = false;
    }
  }, []);

  useEffect(() => {
    void load(null);
  }, [load]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    const text = input.trim();
    if (text === '') return;
    setBusy(true);
    setError(null);
    try {
      const res = await request<StartSearchResponse>('POST', '/search', { input: text });
      onOpen(res.searchRunId);
    } catch (err) {
      setError(failureWords(err));
      if (err instanceof ApiFailure && err.code === 'market_not_set') onMarketNotSet();
    } finally {
      setBusy(false);
    }
  }

  return (
    <section>
      <h1>{s.title}</h1>
      <form className="row" onSubmit={submit}>
        <input
          aria-label={s.inputLabel}
          placeholder={s.inputLabel}
          value={input}
          onChange={(e) => setInput(e.target.value)}
          maxLength={1000}
        />
        <button type="submit" className="primary" disabled={busy}>
          {busy ? s.starting : s.submit}
        </button>
      </form>
      <div role="alert">
        {error !== null && (
          <p className="msg error">
            <WordedText value={error} />
          </p>
        )}
      </div>
      <h2>{s.recentTitle}</h2>
      {recent === null && <p className="muted">{t.loading}</p>}
      {recent?.items.length === 0 && <p className="muted">{s.noRecent}</p>}
      <ul className="plain">
        {recent?.items.map((item) => {
          const v = recentItem(item, formatTime);
          return (
            <li key={v.id} className="card">
              <button type="button" className="link" onClick={() => onOpen(v.id)}>
                {v.input ?? `#${v.id}`}
              </button>
              <p className="muted">
                <WordedText value={v.status} /> · {v.when}
                {v.headline !== null && ` · ${v.headline}`}
              </p>
            </li>
          );
        })}
      </ul>
      {recent !== null && recent.next !== null && (
        <button type="button" onClick={() => load(recent.next)}>
          {t.loadMore}
        </button>
      )}
    </section>
  );
}
