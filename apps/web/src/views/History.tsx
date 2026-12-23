import type { ListingCurrency, ListingHistory } from '@agentic-dasher/shared';
import { lazy, Suspense, useEffect, useState } from 'react';
import { describeFailure, request } from '../http.ts';
import { historyLine, lowestShown, verdictRefusalText } from '../listing-view.ts';
import { t, worded } from '../strings.ts';
import { formatTime, Message, type MoneyLike, MoneyText, WordedText } from '../ui.tsx';

/** The part of the deal judgement (packages/core prices/verdict.ts) this view shows. */
interface Verdict {
  readonly label: string | null;
  readonly today: {
    readonly observationId: number;
    readonly observedAt: string;
    readonly price: MoneyLike;
  } | null;
  readonly daysOfHistory: number;
  readonly lowestRecorded: { readonly observationId: number; readonly price: MoneyLike } | null;
  readonly median90d: MoneyLike | null;
  readonly unjudged: readonly { readonly tier: string; readonly reason: string }[];
}

interface ListingDetail {
  readonly verdict: Verdict | null;
  readonly verdictRefusal: unknown;
}

const PriceChart = lazy(() => import('./PriceChart.tsx'));

/**
 * A listing's price history: the line is drawn in the listing's own currency (the history says
 * which; the card's `currency` stands in for an older server), and reads in any other currency are
 * left out of it and counted (listing-view.ts `historyLine`).
 */
export function HistoryPanel({
  listingId,
  currency: listingCurrency,
}: {
  listingId: number;
  currency?: ListingCurrency;
}) {
  const [history, setHistory] = useState<ListingHistory | null>(null);
  const [detail, setDetail] = useState<ListingDetail | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    Promise.all([
      request<ListingHistory>('GET', `/listings/${listingId}/history`),
      request<ListingDetail>('GET', `/listings/${listingId}`),
    ])
      .then(([h, d]) => {
        if (!live) return;
        setHistory(h);
        setDetail(d);
      })
      .catch((err) => live && setError(describeFailure(err)));
    return () => {
      live = false;
    };
  }, [listingId]);

  if (error !== null) return <Message kind="error" text={error} />;
  if (history === null) return <p className="muted">{t.loading}</p>;

  const { currency, line, chartPoints, otherCurrency, latest } = historyLine(
    history.points,
    history.currency ?? listingCurrency,
  );
  const verdict = detail?.verdict ?? null;
  const lowest = lowestShown(verdict, history.points);

  return (
    <div>
      {currency !== null && line.length > 0 && (
        <p className="muted">{t.historyCurrency(currency)}</p>
      )}
      {line.length === 0 && <p className="muted">{t.historyEmpty}</p>}
      {line.length === 1 && <p className="muted">{t.historyOnePoint}</p>}
      {line.length > 1 && currency && (
        <Suspense fallback={<p>{t.loading}</p>}>
          <PriceChart points={chartPoints} currency={currency} />
        </Suspense>
      )}
      {otherCurrency > 0 && currency !== null && (
        <p className="muted">{t.otherCurrencyPoints(otherCurrency, currency)}</p>
      )}
      <dl className="facts">
        <dt>{t.latestPrice}</dt>
        <dd>
          {latest !== null && currency !== null ? (
            <>
              <MoneyText value={{ amountMinor: latest.effective as number, currency }} />{' '}
              <span className="muted">({formatTime(latest.observedAt)})</span>
            </>
          ) : (
            <span className="muted">{t.unknown}</span>
          )}
        </dd>
        <dt>{t.verdict}</dt>
        <dd>
          {verdict === null && detail?.verdictRefusal ? (
            <WordedText value={verdictRefusalText(detail.verdictRefusal)} />
          ) : verdict?.label ? (
            <WordedText value={worded(t.verdictLabel, verdict.label, t.verdictNone)} />
          ) : (
            t.verdictNone
          )}
          {verdict !== null && (
            <span className="muted"> · {t.daysOfHistory(verdict.daysOfHistory)}</span>
          )}
        </dd>
        {verdict?.median90d && (
          <>
            <dt>{t.median90d}</dt>
            <dd>
              <MoneyText value={verdict.median90d} />
            </dd>
          </>
        )}
        {lowest !== null && (
          <>
            <dt>{lowest.label}</dt>
            <dd>
              <MoneyText value={lowest.price} />
            </dd>
          </>
        )}
      </dl>
      {verdict !== null && verdict.label === null && verdict.unjudged.length > 0 && (
        <p className="muted">
          {[
            ...new Set(
              verdict.unjudged.map((u) => t.unjudgedReason[u.reason] ?? t.unjudgedUnknown),
            ),
          ].join(' · ')}
        </p>
      )}
    </div>
  );
}
