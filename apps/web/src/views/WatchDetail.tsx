// One watch with its listings (GET /api/watches/:id): controls, rules, per-listing actions, history.
import type {
  SettingsResponse,
  WatchDetail,
  WatchListingView,
  WatchView,
} from '@agentic-dasher/shared';
import { type FormEvent, useCallback, useEffect, useRef, useState } from 'react';
import { describeFailure, request } from '../http.ts';
import {
  atTargetText,
  availabilityText,
  checkNowText,
  checkUnderWay,
  goneRunText,
  heldText,
  listingHeading,
  otherCurrencyText,
  priceShown,
  showsCondition,
  sortListings,
  trustPoints,
} from '../listing-view.ts';
import {
  basisPointsToPercent,
  exponentOf,
  minorToDecimal,
  parseAmount,
  percentToBasisPoints,
} from '../money.ts';
import { t, worded } from '../strings.ts';
import { ExternalLink, formatTime, isHttpUrl, Message, MoneyText, WordedText } from '../ui.tsx';
import { HistoryPanel } from './History.tsx';
import { LookupLine } from './Watches.tsx';

const REFETCH_AFTER_MS = 4000;

/** The fields that are not as in `from`. */
function differing<T extends object>(fields: Partial<T>, from: T): Partial<T> {
  const others = Object.entries(fields).filter(([name, value]) => value !== from[name as keyof T]);
  return Object.fromEntries(others) as Partial<T>;
}

export function Rules({
  watch,
  listings,
  marketCurrency,
  onSaved,
}: {
  watch: WatchView;
  listings: readonly WatchListingView[];
  marketCurrency: string | null;
  /** The watch as the server saved it. */
  onSaved: (watch: WatchView) => void;
}) {
  const target = watch.rules.targetPrice;
  const saved = {
    drop:
      watch.rules.dropBasisPoints === null ? '' : basisPointsToPercent(watch.rules.dropBasisPoints),
    target:
      target === null ? '' : minorToDecimal(target.amountMinor, exponentOf(target.currency) ?? 0),
    restock: watch.rules.restock,
  };
  // What the person changed and has not saved, field by field: it stays when the watch is read
  // again, while a field they left alone follows what is saved (P2-V1).
  const [changed, setChanged] = useState<Partial<typeof saved>>({});
  const { drop, target: targetText, restock } = { ...saved, ...changed };
  const [busy, setBusy] = useState(false);
  // During a save, what will be saved is not known yet: a field put back to its old value is kept
  // as typed until the answer comes.
  const change = (field: Partial<typeof saved>) =>
    setChanged((now) => (busy ? { ...now, ...field } : differing({ ...now, ...field }, saved)));
  /** What the server answered to a save that failed. */
  const [error, setError] = useState<string | null>(null);
  /** The field a save was stopped for: its error stands while that field is still wrong. */
  const [stopped, setStopped] = useState<'drop' | 'target' | null>(null);

  // A new amount is one of the watch's currency, adopted from its first real read. Before that read
  // it is one of the saved target's, else of the user's market (the server flags a mismatch later:
  // `targetCurrencyMismatch`). A saved target nobody changed keeps its own, and is not sent.
  // Nothing is ever converted.
  const newCurrency = watch.currency ?? target?.currency ?? marketCurrency;
  const targetChanged = targetText !== saved.target;
  const currency = target === null || targetChanged ? newCurrency : target.currency;
  const exponent = currency === null ? null : exponentOf(currency);

  // What is typed, before it is saved: null for nothing, or for what is no amount above zero.
  const typed = exponent === null ? null : parseAmount(targetText, exponent);
  // A saved target in another currency than the watch's is never compared, so it is not met either.
  const neverCompared = watch.targetCurrencyMismatch && !targetChanged;
  const alreadyMet =
    currency === null || typed === null || typed <= 0 || neverCompared
      ? null
      : atTargetText(watch, listings, { amountMinor: typed, currency });

  const basisPoints = drop.trim() === '' ? null : percentToBasisPoints(drop);
  const wrong = {
    drop:
      drop.trim() !== '' && (basisPoints === null || basisPoints <= 0 || basisPoints >= 10_000)
        ? t.dropInvalid
        : null,
    target:
      targetChanged &&
      targetText.trim() !== '' &&
      (typed === null || typed <= 0) &&
      currency !== null &&
      exponent !== null
        ? t.targetInvalid(currency, exponent)
        : null,
  };

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    const at = wrong.drop !== null ? 'drop' : wrong.target !== null ? 'target' : null;
    setStopped(at);
    if (at !== null) return;
    const body: Record<string, unknown> = { restock, dropBasisPoints: basisPoints };
    if (targetChanged && currency !== null && exponent !== null) {
      body.targetPrice = typed === null ? null : { amountMinor: typed, currency };
    }
    setBusy(true);
    try {
      const answer = await request<{ watch: WatchView }>('PATCH', `/watches/${watch.id}`, body);
      onSaved(answer.watch);
      // Now saved, unless it was changed again meanwhile.
      setChanged((now) => differing(now, { drop, target: targetText, restock }));
    } catch (err) {
      setChanged((now) => differing(now, saved));
      setError(describeFailure(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="card" onSubmit={submit}>
      <h2>{t.rulesTitle}</h2>
      <label htmlFor="drop">{t.dropLabel}</label>
      <input
        id="drop"
        inputMode="decimal"
        value={drop}
        onChange={(e) => change({ drop: e.target.value })}
      />
      <label htmlFor="target">{t.targetLabel(currency)}</label>
      <input
        id="target"
        inputMode="decimal"
        value={targetText}
        disabled={newCurrency === null || exponentOf(newCurrency) === null}
        onChange={(e) => change({ target: e.target.value })}
      />
      {neverCompared && <p className="msg warn">{t.targetMismatch}</p>}
      {alreadyMet !== null && <p className="muted">{alreadyMet}</p>}
      <label className="inline">
        <input
          type="checkbox"
          checked={restock}
          onChange={(e) => change({ restock: e.target.checked })}
        />
        {t.restockLabel}
      </label>
      <Message kind="error" text={stopped === null ? error : wrong[stopped]} />
      <div className="actions">
        <button type="submit" className="primary" disabled={busy || watch.status === 'archived'}>
          {busy ? t.saving : t.save}
        </button>
      </div>
    </form>
  );
}

/** The watch's reference price and how it came, in the words of the list of watches. */
export function ReferenceLine({ watch }: { watch: WatchView }) {
  const reference = watch.reference;
  return (
    <p>
      {t.reference}: <MoneyText value={reference?.price ?? null} empty={t.referenceNone} />
      {reference !== null && (
        <span className="muted">
          {' '}
          (<WordedText value={worded(t.referenceKind, reference.kind, t.referenceKindUnknown)} />)
        </span>
      )}
    </p>
  );
}

/** The listing's price in its own currency, with its freshness in words (listing-view.ts). */
function PriceLine({ listing }: { listing: WatchListingView }) {
  const shown = priceShown(listing, formatTime);
  if (shown.kind === 'none') return <span className="muted">{shown.note}</span>;
  const price = shown.read;
  const showSticker =
    price.sticker !== null &&
    (price.effective === null ||
      price.sticker.amountMinor !== price.effective.amountMinor ||
      price.sticker.currency !== price.effective.currency);
  return (
    <span>
      <span className={shown.kind === 'current' ? 'price' : 'price old'}>
        <MoneyText value={price.effective} />
      </span>
      {showSticker && (
        <span className="muted">
          {' '}
          ({t.sticker} <MoneyText value={price.sticker} />)
        </span>
      )}{' '}
      <span className={shown.kind === 'current' ? 'badge ok' : 'badge warn'}>{shown.note}</span>
    </span>
  );
}

/** The store's trust tier: its own look, an icon and words; never colour alone (M5). */
const TIER_ICON: Readonly<Record<string, string>> = {
  known: '✓',
  unverified: '?',
  caution: '!',
  blocked: '×',
};

export function TrustBadge({ tier }: { tier: string }) {
  const label = worded(t.trustTier, tier, t.trustTierUnknown);
  return (
    <span className={`badge tier tier-${Object.hasOwn(TIER_ICON, tier) ? tier : 'unknown'}`}>
      <span aria-hidden="true" className="tier-icon">
        {TIER_ICON[tier] ?? '?'}
      </span>{' '}
      <WordedText value={label} />
    </span>
  );
}

/** What speaks for the store and what to check, under visible headings (M5). */
function TrustPointsList({ reasons }: { reasons: readonly string[] }) {
  const { reassurances, cautions } = trustPoints(reasons, Date.now());
  if (reassurances.length === 0 && cautions.length === 0) return null;
  return (
    <div className="trust-points">
      {cautions.length > 0 && (
        <div className="trust-cautions">
          <h4>{t.trustCautions}</h4>
          <ul>
            {cautions.map((c) => (
              <li key={c}>{c}</li>
            ))}
          </ul>
        </div>
      )}
      {reassurances.length > 0 && (
        <div className="trust-reassurances">
          <h4>{t.trustReassurances}</h4>
          <ul>
            {reassurances.map((r) => (
              <li key={r}>{r}</li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

/**
 * Which variant the listing tracks and how it was chosen (S§5.2, S§5.12), and the switch to another
 * one its last read saw: the server follows a new listing for it, so prices never mix variants.
 */
function VariantLine({
  watchId,
  listing,
  onChanged,
  archived,
}: {
  watchId: number;
  listing: WatchListingView;
  onChanged: () => void;
  archived: boolean;
}) {
  const [key, setKey] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const variant = listing.variant;
  if (variant === null || variant === undefined) return null;

  async function switchTo(e: FormEvent) {
    e.preventDefault();
    if (key === '') return;
    setError(null);
    setBusy(true);
    try {
      await request('POST', `/watches/${watchId}/listings/${listing.listingId}/variant`, { key });
      setKey('');
      onChanged();
    } catch (err) {
      setError(describeFailure(err));
    } finally {
      setBusy(false);
    }
  }

  const id = `variant-${listing.listingId}`;
  return (
    <div>
      {listing.role === 'excluded' ? (
        <p>{t.notFollowedVariant(variant.label)}</p>
      ) : (
        <p>{t.trackingVariant(variant.label, variant.chosenBy)}</p>
      )}
      {variant.chosenBy === 'default' && listing.role !== 'excluded' && (
        <p className="muted">{t.defaultVariantHint}</p>
      )}
      {variant.choices.length > 0 && listing.role === 'tracked' && !archived && (
        <form onSubmit={switchTo}>
          <label htmlFor={id}>{t.otherVariant}</label>
          <select id={id} value={key} onChange={(e) => setKey(e.target.value)}>
            <option value="">{t.chooseVariant}</option>
            {variant.choices.map((c) => (
              <option key={c.key} value={c.key}>
                {c.label}
              </option>
            ))}
          </select>
          <div className="actions">
            <button type="submit" disabled={busy || key === ''}>
              {t.trackVariant}
            </button>
          </div>
        </form>
      )}
      <Message kind="error" text={error} />
    </div>
  );
}

function ListingCard({
  watchId,
  listing,
  onChanged,
  archived,
}: {
  watchId: number;
  listing: WatchListingView;
  onChanged: () => void;
  archived: boolean;
}) {
  const [showHistory, setShowHistory] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const [busy, setBusy] = useState(false);
  const held = heldText(listing);

  async function act(action: 'exclude' | 'track' | 'wrong-match' | 'unblock') {
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      const answer = await request<{ changed?: boolean }>(
        'POST',
        `/watches/${watchId}/listings/${listing.listingId}/${action}`,
        {},
      );
      if (action === 'unblock') {
        setNotice(answer?.changed === false ? t.unblockedNothing : t.unblocked);
      }
      // The button goes away with what it ended: keep focus on this listing.
      if (action === 'unblock' || held !== null) headingRef.current?.focus();
      onChanged();
    } catch (err) {
      setError(describeFailure(err));
    } finally {
      setBusy(false);
    }
  }

  const heading = listingHeading(listing);
  const observed = showsCondition(listing);
  const otherCurrency = otherCurrencyText(listing, formatTime);
  const goneRun = goneRunText(listing, formatTime);
  return (
    <article className={listing.role === 'excluded' ? 'card past' : 'card'}>
      <h3 ref={headingRef} tabIndex={-1}>
        {heading.title}
        {heading.version !== null && <span className="version"> · {heading.version}</span>}
      </h3>
      <p className="muted page-path">
        {listing.storeHost}
        {heading.path}
      </p>
      <div className="chips">
        <TrustBadge tier={listing.trustTier} />
        <span className={listing.role === 'tracked' ? 'badge' : 'badge muted-badge'}>
          <WordedText value={worded(t.role, listing.role, t.roleUnknown)} />
        </span>
        {observed && listing.conditionUnknown && (
          <span className="badge warn">{t.conditionUnknownFlag}</span>
        )}
        {listing.gone && <span className="badge warn">{t.goneFlag}</span>}
      </div>
      {listing.gone && (
        <p className="msg warn">
          {t.goneLine(
            listing.gone.reason === null ? null : (t.goneReason[listing.gone.reason] ?? null),
            formatTime(listing.gone.at),
          )}
        </p>
      )}
      {goneRun !== null && <p className="msg warn">{goneRun}</p>}
      {listing.blocked && <p className="muted">{t.blockedLine}</p>}
      {held !== null && <p className="msg warn">{held}</p>}
      <TrustPointsList reasons={listing.trustReasons ?? []} />
      <VariantLine watchId={watchId} listing={listing} onChanged={onChanged} archived={archived} />
      <p>
        <PriceLine listing={listing} />
      </p>
      {otherCurrency !== null && <p className="msg warn">{otherCurrency}</p>}
      <dl className="facts">
        <dt>{t.availability}</dt>
        <dd>
          <WordedText value={availabilityText(listing, formatTime)} />
        </dd>
        {observed && (
          <>
            <dt>{t.condition}</dt>
            <dd>
              <WordedText
                value={worded(t.conditionLabel, listing.condition, t.conditionUnknownCode)}
              />
            </dd>
          </>
        )}
        <dt>{t.lastRead}</dt>
        <dd>{formatTime(listing.lastReadAt, t.notReadYet)}</dd>
        <dt>{t.nextCheck}</dt>
        <dd>{formatTime(listing.nextCheckAt, t.unknown)}</dd>
        {listing.consecutiveErrors > 0 && (
          <>
            <dt>{t.errors}</dt>
            <dd>{listing.consecutiveErrors}</dd>
          </>
        )}
        {listing.lastError !== null && (
          <>
            <dt>{t.lastError}</dt>
            <dd>
              <WordedText value={worded(t.readFailure, listing.lastError, t.readFailureUnknown)} />
            </dd>
          </>
        )}
      </dl>
      {isHttpUrl(listing.url) && (
        <p>
          <ExternalLink href={listing.url} />
        </p>
      )}
      <Message kind="error" text={error} />
      <Message kind="ok" text={notice} />
      <div className="actions">
        {listing.role !== 'excluded' && (
          <button type="button" disabled={busy || archived} onClick={() => act('exclude')}>
            {t.exclude}
          </button>
        )}
        {(listing.role !== 'tracked' || held !== null) && (
          <button type="button" disabled={busy || archived} onClick={() => act('track')}>
            {held === null ? t.track : t.alertToo}
          </button>
        )}
        <button type="button" disabled={busy || archived} onClick={() => act('wrong-match')}>
          {t.wrongMatch}
        </button>
        {(listing.gone || listing.blocked) && (
          <button type="button" disabled={busy || archived} onClick={() => act('unblock')}>
            {t.unblock}
          </button>
        )}
        <button type="button" onClick={() => setShowHistory((s) => !s)}>
          {showHistory ? t.hideHistory : t.history}
        </button>
      </div>
      {showHistory && <HistoryPanel listingId={listing.listingId} currency={listing.currency} />}
    </article>
  );
}

export function WatchDetailView({ id, onBack }: { id: number; onBack: () => void }) {
  const [detail, setDetail] = useState<WatchDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** Counts the reads of the page: an answer that a later read overtook is not shown. */
  const newest = useRef(0);

  const load = useCallback(async () => {
    newest.current += 1;
    const mine = newest.current;
    try {
      const read = await request<WatchDetail>('GET', `/watches/${id}`);
      if (mine === newest.current) setDetail(read);
    } catch (err) {
      if (mine === newest.current) setError(describeFailure(err));
    }
  }, [id]);

  useEffect(() => {
    void load();
  }, [load]);

  const [marketCurrency, setMarketCurrency] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    request<SettingsResponse>('GET', '/settings')
      .then((res) => {
        const v = res.settings.find((s) => s.key === 'market.currency')?.value;
        if (live && typeof v === 'string') setMarketCurrency(v);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);

  async function run(fn: () => Promise<unknown>) {
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      await fn();
      await load();
    } catch (err) {
      setError(describeFailure(err));
    } finally {
      setBusy(false);
    }
  }

  async function checkNow() {
    setError(null);
    setBusy(true);
    try {
      const answer = await request<{ watch?: unknown }>('POST', '/refresh', { watchId: id });
      const said = checkNowText(answer?.watch, formatTime);
      setNotice(said);
      if (!checkUnderWay(answer?.watch)) {
        await load();
        setBusy(false);
        return;
      }
      setTimeout(async () => {
        await load();
        // It said that the page would refresh; a notice given since then stays.
        setNotice((now) => (now === said ? null : now));
        setBusy(false);
      }, REFETCH_AFTER_MS);
    } catch (err) {
      setError(describeFailure(err));
      setBusy(false);
    }
  }

  if (detail === null) {
    return (
      <section>
        <button type="button" onClick={onBack}>
          {t.back}
        </button>
        <Message kind="error" text={error} />
        {error === null && <p className="muted">{t.loading}</p>}
      </section>
    );
  }

  const { watch, listings } = detail;
  const archived = watch.status === 'archived';
  return (
    <section>
      <button type="button" onClick={onBack}>
        {t.back}
      </button>
      <h1>{isHttpUrl(watch.input) ? <ExternalLink href={watch.input} /> : watch.input}</h1>
      <div className="chips">
        <span className={`badge ${watch.status === 'active' ? '' : 'warn'}`}>
          <WordedText value={worded(t.status, watch.status, t.statusUnknown)} />
        </span>
        <LookupLine watch={watch} />
      </div>
      <ReferenceLine watch={watch} />
      <p className="muted">
        {t.counts(watch.counts.tracked, watch.counts.candidate, watch.counts.excluded)}
      </p>
      <div className="actions">
        <button type="button" className="primary" disabled={busy || archived} onClick={checkNow}>
          {busy ? t.checking : t.checkNow}
        </button>
        {watch.status === 'active' && (
          <button
            type="button"
            disabled={busy}
            onClick={() => run(() => request('PATCH', `/watches/${id}`, { paused: true }))}
          >
            {t.pause}
          </button>
        )}
        {watch.status === 'paused' && (
          <button
            type="button"
            disabled={busy}
            onClick={() => run(() => request('PATCH', `/watches/${id}`, { paused: false }))}
          >
            {t.resume}
          </button>
        )}
        {!archived && (
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              if (window.confirm(t.archiveConfirm)) {
                void run(() => request('DELETE', `/watches/${id}`, {}));
              }
            }}
          >
            {t.archive}
          </button>
        )}
      </div>
      <Message kind="error" text={error} />
      <Message kind="ok" text={notice} />
      <Rules
        key={watch.id}
        watch={watch}
        listings={listings}
        marketCurrency={marketCurrency}
        onSaved={(saved) => {
          setNotice(t.rulesSaved);
          setDetail((now) => (now === null ? now : { ...now, watch: saved }));
          void load();
        }}
      />
      <h2>{t.listingsTitle}</h2>
      {listings.length === 0 && <p className="muted">{t.noListings}</p>}
      {sortListings(listings).map((l) => (
        <ListingCard
          key={l.listingId}
          watchId={watch.id}
          listing={l}
          onChanged={load}
          archived={archived}
        />
      ))}
    </section>
  );
}
