// The home screen of Phase 1: the paste box and the list of watches (S§5.12 Watches).
import type { CreateWatchResponse, WatchLastAlert, WatchView } from '@agentic-dasher/shared';
import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { ApiFailure, describeFailure, request } from '../http.ts';
import { t, worded } from '../strings.ts';
import {
  Button,
  ExternalLink,
  Form,
  formatTime,
  isHttpUrl,
  Message,
  MoneyText,
  WordedText,
} from '../ui.tsx';
import { noAlertMark } from './watch-alerts.ts';

export function LookupLine({ watch }: { watch: WatchView }) {
  const lookup = watch.lookup;
  if (lookup === null) return null;
  // The lookup error is a code (WATCH_LOOKUP_ERRORS), put in words here; never stored text.
  const error = lookup.error;
  const shown = lookup.state === 'failed' || (lookup.state === 'queued' && error !== null);
  return (
    <>
      <span className={`badge ${lookup.state === 'failed' ? 'error' : ''}`}>
        <WordedText value={worded(t.lookupState, lookup.state, t.lookupStateUnknown)} />
      </span>
      {shown && (
        <p className="msg warn">
          {error === 'no_discovery_source' && watch.kind === 'query' ? (
            t.noDiscoverySource
          ) : (
            <WordedText
              value={
                error === null
                  ? { text: t.lookupErrorUnknown, code: null }
                  : worded(t.lookupErrorText, error, t.lookupErrorUnknown)
              }
            />
          )}{' '}
          {lookup.state === 'queued' ? t.lookupRetrying : t.lookupGaveUp(lookup.attempts)}
        </p>
      )}
    </>
  );
}

/** Beside "active", in the list and on the watch's own page, where the server says so (S§5.8). */
export function NoShopReadable({ watch }: { watch: WatchView }) {
  return watch.noShopReadable && <span className="badge warn">{t.noShopReadable}</span>;
}

function AlertLine({ label, alert }: { label: string; alert: WatchLastAlert | null }) {
  if (alert === null) return null;
  return (
    <li className="muted">
      {label}: {formatTime(alert.createdAt)} · {t.delivery[alert.delivery] ?? alert.delivery}
      {alert.price !== null && (
        <>
          {' · '}
          <MoneyText value={alert.price} />
        </>
      )}
    </li>
  );
}

export function WatchCard({ watch, onOpen }: { watch: WatchView; onOpen: () => void }) {
  const mark = noAlertMark(watch.alerts);
  return (
    <article className="card">
      <h3>{isHttpUrl(watch.input) ? <ExternalLink href={watch.input} /> : watch.input}</h3>
      <div className="chips">
        <span className={`badge ${watch.status === 'active' ? '' : 'warn'}`}>
          <WordedText value={worded(t.status, watch.status, t.statusUnknown)} />
        </span>
        {mark !== null && <span className="badge warn">{mark}</span>}
        <NoShopReadable watch={watch} />
        <LookupLine watch={watch} />
      </div>
      <p className="muted">
        {t.counts(watch.counts.tracked, watch.counts.candidate, watch.counts.excluded)}
      </p>
      <p>
        {t.reference}: <MoneyText value={watch.reference?.price ?? null} empty={t.referenceNone} />
        {watch.reference !== null && (
          <span className="muted">
            {' '}
            (
            <WordedText
              value={worded(t.referenceKind, watch.reference.kind, t.referenceKindUnknown)}
            />
            )
          </span>
        )}
      </p>
      <ul className="plain">
        <AlertLine label={t.lastDropAlert} alert={watch.lastAlerts.price_drop} />
        <AlertLine label={t.lastRestockAlert} alert={watch.lastAlerts.restock} />
      </ul>
      <div className="actions">
        <Button about={watch.input} onClick={onOpen}>
          {t.open}
        </Button>
      </div>
    </article>
  );
}

export function WatchesView({
  onOpen,
  onMarketNotSet,
}: {
  onOpen: (id: number) => void;
  onMarketNotSet: () => void;
}) {
  const [watches, setWatches] = useState<readonly WatchView[] | null>(null);
  const [includeArchived, setIncludeArchived] = useState(false);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await request<{ watches: WatchView[] }>(
        'GET',
        `/watches${includeArchived ? '?includeArchived=1' : ''}`,
      );
      setWatches(res.watches);
    } catch (err) {
      setError(describeFailure(err));
    }
  }, [includeArchived]);

  useEffect(() => {
    void load();
  }, [load]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setNotice(null);
    const text = input.trim();
    if (text === '') return;
    setBusy(true);
    try {
      const res = await request<CreateWatchResponse>('POST', '/watches', { input: text });
      setInput('');
      setNotice(res.created ? t.watchCreated : t.watchExists);
      await load();
    } catch (err) {
      if (err instanceof ApiFailure && err.code === 'market_not_set') {
        setError(t.marketNotSet);
        onMarketNotSet();
      } else {
        setError(describeFailure(err));
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <section>
      <h1>{t.watchesTitle}</h1>
      <Form className="row" onSubmit={submit}>
        <input
          aria-label={t.pastePlaceholder}
          placeholder={t.pastePlaceholder}
          value={input}
          onChange={(e) => setInput(e.target.value)}
          maxLength={4000}
        />
        <Button type="submit" className="primary" closed={busy}>
          {busy ? t.checking : t.pasteSubmit}
        </Button>
      </Form>
      <Message kind="error" text={error} />
      <Message kind="ok" text={notice} />
      <label className="inline">
        <input
          type="checkbox"
          checked={includeArchived}
          onChange={(e) => setIncludeArchived(e.target.checked)}
        />
        {t.showArchived}
      </label>
      {watches === null && <p className="muted">{t.loading}</p>}
      {watches !== null && watches.length === 0 && <p className="muted">{t.noWatches}</p>}
      {watches?.map((w) => (
        <WatchCard key={w.id} watch={w} onOpen={() => onOpen(w.id)} />
      ))}
    </section>
  );
}
