// One watch with its listings (GET /api/watches/:id): controls, rules, per-listing actions, history.
import type {
  ProductNumberResponse,
  SettingsResponse,
  WatchDetail,
  WatchListingView,
  WatchView,
} from '@agentic-dasher/shared';
import { type FormEvent, useCallback, useEffect, useRef, useState } from 'react';
import { ApiFailure, describeFailure, request } from '../http.ts';
import {
  atTargetText,
  availabilityText,
  checkNowText,
  checkUnderWay,
  endedText,
  goneRunText,
  heldText,
  listingHeading,
  listingName,
  otherCurrencyText,
  priceShown,
  productOffer,
  refusedText,
  showsCondition,
  sortListings,
  takenText,
  trustPoints,
  versionAdvice,
} from '../listing-view.ts';
import {
  basisPointsToPercent,
  exponentOf,
  minorToDecimal,
  parseAmount,
  percentToBasisPoints,
} from '../money.ts';
import { t, worded } from '../strings.ts';
import {
  Button,
  ExternalLink,
  formatTime,
  isHttpUrl,
  Message,
  MoneyText,
  useFocusHeld,
  WordedText,
} from '../ui.tsx';
import { HistoryPanel } from './History.tsx';
import { LookupLine, NoShopReadable } from './Watches.tsx';
import { noAlertHere, watchAlertsText } from './watch-alerts.ts';

const REFETCH_AFTER_MS = 4000;

/** What stands in the target field, and the currency its label names for it; none for no amount. */
interface TargetField {
  readonly text: string;
  readonly currency: string | null;
}
interface Fields {
  readonly drop: string;
  readonly target: TargetField;
  readonly restock: boolean;
}

/**
 * The edits whose `data` is just what they put in. A keyboard that composes a word gives the whole
 * word again at each key, so its `data` does not say that the rest was replaced.
 */
const PUTS_IN: ReadonlySet<string> = new Set(['insertText', 'insertFromPaste']);

const sameTarget = (a: TargetField, b: TargetField) =>
  a.text === b.text && a.currency === b.currency;

/** The fields that are not as in `from`. */
function differing(fields: Partial<Fields>, from: Fields): Partial<Fields> {
  const { drop, target, restock } = fields;
  return {
    ...(drop !== undefined && drop !== from.drop && { drop }),
    ...(target !== undefined && !sameTarget(target, from.target) && { target }),
    ...(restock !== undefined && restock !== from.restock && { restock }),
  };
}

export function Rules({
  watch,
  listings,
  marketCurrency,
  onSave,
  onSaved,
  onStale,
}: {
  watch: WatchView;
  listings: readonly WatchListingView[];
  marketCurrency: string | null;
  /** Save was pressed: what the page said of the one before no longer holds. */
  onSave: () => void;
  /** The watch as the server saved it, and what is said of it. */
  onSaved: (watch: WatchView, said: string) => void;
  /** The server refused what this page still offered: reads the watch again. */
  onStale: () => Promise<void>;
}) {
  const target = watch.rules.targetPrice;
  const saved: Fields = {
    drop:
      watch.rules.dropBasisPoints === null ? '' : basisPointsToPercent(watch.rules.dropBasisPoints),
    target:
      target === null
        ? { text: '', currency: null }
        : {
            text: minorToDecimal(target.amountMinor, exponentOf(target.currency) ?? 0),
            currency: target.currency,
          },
    restock: watch.rules.restock,
  };
  // What the person changed and has not saved, field by field: it stays when the watch is read
  // again, while a field they left alone follows what is saved (P2-V1).
  const [changed, setChanged] = useState<Partial<Fields>>({});
  const { drop, target: inField, restock } = { ...saved, ...changed };
  const [busy, setBusy] = useState(false);
  /** How often Save was pressed: a refusal that is the same again is announced again. */
  const [saves, setSaves] = useState(0);
  // During a save, what will be saved is not known yet: a field put back to its old value is kept
  // as typed until the answer comes.
  const change = (field: Partial<Fields>) =>
    setChanged((now) => (busy ? { ...now, ...field } : differing({ ...now, ...field }, saved)));
  /** What the server answered to a save that failed. */
  const [error, setError] = useState<string | null>(null);
  /** The field a save was stopped for: its error stands while that field is still wrong. */
  const [stopped, setStopped] = useState<'drop' | 'target' | null>(null);

  // A new amount is one of the watch's currency, adopted from its first real read. Before that read
  // it is one of the saved target's, else of the user's market. A saved target nobody changed keeps
  // its own, and is not sent. Nothing is ever converted.
  const beforeFirstRead = target?.currency ?? marketCurrency;
  const newCurrency = watch.currency ?? beforeFirstRead;
  const targetChanged = !sameTarget(inField, saved.target);
  const currency = inField.currency ?? newCurrency;
  const exponent = currency === null ? null : exponentOf(currency);

  /**
   * An amount keeps its currency however it is edited, a saved one too, and also when the watch
   * takes another one meanwhile. A new one begins once nothing of it is left: the field was empty,
   * or this edit put in all that stands there now. The saved digits brought back by an undo are no
   * new amount: they are the saved target.
   */
  function typeTarget(text: string, edit: InputEvent) {
    if (text.trim() === '') return change({ target: { text, currency: null } });
    if (
      (edit.inputType === 'historyUndo' || edit.inputType === 'historyRedo') &&
      text === saved.target.text
    ) {
      return change({ target: saved.target });
    }
    const begun = PUTS_IN.has(edit.inputType) && edit.data === text ? null : inField.currency;
    change({ target: { text, currency: begun ?? newCurrency } });
  }

  // What is typed, before it is saved: null for nothing, or for what is no amount above zero.
  const typed = exponent === null ? null : parseAmount(inField.text, exponent);
  // An amount in another currency than the watch's: a saved one is never compared, so it is not met
  // either, and a typed one is not saved (the server refuses it: 409).
  const clash =
    inField.currency !== null && watch.currency !== null && inField.currency !== watch.currency
      ? ([inField.currency, watch.currency] as const)
      : null;
  const alreadyMet =
    currency === null || typed === null || typed <= 0 || clash !== null
      ? null
      : atTargetText(watch, listings, { amountMinor: typed, currency });
  /** The field's currency, wherever it is not the one a person here would expect. */
  const note =
    clash !== null
      ? (targetChanged ? t.targetTypedIn : t.targetMismatch)(...clash)
      : watch.currency !== null && beforeFirstRead !== null && watch.currency !== beforeFirstRead
        ? t.targetIn(watch.currency)
        : null;

  const basisPoints = drop.trim() === '' ? null : percentToBasisPoints(drop);
  const wrong = {
    drop:
      drop.trim() !== '' && (basisPoints === null || basisPoints <= 0 || basisPoints >= 10_000)
        ? t.dropInvalid
        : null,
    target: !targetChanged
      ? null
      : clash !== null
        ? t.targetNotSaved(...clash)
        : inField.text.trim() !== '' &&
            (typed === null || typed <= 0) &&
            currency !== null &&
            exponent !== null
          ? t.targetInvalid(currency, exponent)
          : null,
  };
  // What the server said of a refused save stands, whatever is in the fields by then, until the
  // form's own "Nothing was saved" says it better: then for good.
  const unsaved = stopped === 'target' && clash !== null ? wrong.target : null;
  useEffect(() => {
    if (unsaved !== null && error !== null) setError(null);
  }, [unsaved, error]);
  const failure = unsaved ?? error ?? (stopped === null ? null : wrong[stopped]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    onSave();
    setSaves((n) => n + 1);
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
      // Where no rule was left the server put its default in (core watches/intake.ts).
      const stored = answer.watch.rules.dropBasisPoints;
      const putIn = basisPoints === null && stored !== null;
      const said = putIn ? t.rulesSavedWithDrop(basisPointsToPercent(stored)) : t.rulesSaved;
      onSaved(answer.watch, said);
      // Now saved, unless it was changed again meanwhile.
      setChanged((now) => differing(now, { drop, target: inField, restock }));
    } catch (err) {
      setChanged((now) => differing(now, saved));
      // A 409 is about the watch as it is now, which this page does not show yet.
      const refused = err instanceof ApiFailure && err.status === 409 ? err.code : null;
      if (refused !== null) await onStale();
      if (refused === 'currency_mismatch') setStopped('target');
      const said = describeFailure(err);
      setError(refused === 'currency_mismatch' ? t.nothingSaved(said) : said);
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
        value={inField.text}
        disabled={newCurrency === null || exponentOf(newCurrency) === null}
        aria-describedby="target-note"
        // Not onChange: React does not call that when the same digits are typed over themselves.
        onInput={(e) => typeTarget(e.currentTarget.value, e.nativeEvent as InputEvent)}
      />
      <div id="target-note">
        <Message kind={clash === null ? 'muted' : 'warn'} text={note} />
      </div>
      {alreadyMet !== null && <p className="muted">{alreadyMet}</p>}
      <label className="inline">
        <input
          type="checkbox"
          checked={restock}
          onChange={(e) => change({ restock: e.target.checked })}
        />
        {t.restockLabel}
      </label>
      <Message kind="error" text={failure} nth={saves} />
      <div className="actions">
        <Button
          type="submit"
          className="primary"
          disabled={watch.status === 'archived'}
          closed={busy}
        >
          {busy ? t.saving : t.save}
        </Button>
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
  name,
  onPress,
  onChanged,
  archived,
}: {
  watchId: number;
  listing: WatchListingView;
  /** What its button acts on, for the button's accessible name. */
  name: string;
  /** The button is pressed: it can go away with the answer. */
  onPress: () => void;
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
    onPress();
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
            <Button type="submit" disabled={key === ''} closed={busy} about={name}>
              {t.trackVariant}
            </Button>
          </div>
        </form>
      )}
      <Message kind="error" text={error} />
    </div>
  );
}

/**
 * "This is still my product", and the same taken back (S§5.8): each button beside what it does, the
 * answer beside them, and above them that such a word ended by itself. The press sends the two
 * numbers this page shows, so one that is old changes nothing. Mounted also with nothing to offer, so
 * that the answer is announced.
 */
function ProductNumber({
  watch,
  listing,
  name,
  onPress,
  onChanged,
}: {
  watch: WatchView;
  listing: WatchListingView;
  /** What its button acts on, for the button's accessible name. */
  name: string;
  /** The button is pressed: it can go away with the answer. */
  onPress: () => void;
  onChanged: () => void;
}) {
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const offer = productOffer(listing, watch);
  const taken = takenText(listing, watch, formatTime);
  const ended = endedText(listing, watch, formatTime);
  const id = `product-${listing.listingId}`;

  async function give(to: string, done: string) {
    onPress();
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      const answer = await request<ProductNumberResponse>(
        'POST',
        `/watches/${watch.id}/listings/${listing.listingId}/product`,
        { from: listing.product?.now, to },
      );
      setNotice(answer.changed ? done : t.product.unchanged);
      onChanged();
    } catch (err) {
      setError(describeFailure(err));
    } finally {
      setBusy(false);
    }
  }
  const button = (hint: string, to: string, words: string, done: string) => (
    <div className="actions">
      <Button closed={busy} about={name} aria-describedby={hint} onClick={() => give(to, done)}>
        {words}
      </Button>
    </div>
  );
  return (
    <div>
      {ended !== null && <p className="muted">{ended}</p>}
      {offer !== null && (
        <>
          <p id={`${id}-offer`}>{offer.hint}</p>
          {button(`${id}-offer`, offer.to, t.product.take, t.product.took)}
        </>
      )}
      {taken !== null && (
        <>
          <p id={`${id}-taken`} className="muted">
            {taken.text}
          </p>
          {taken.back !== null &&
            button(`${id}-taken`, taken.back, t.product.takeBack, t.product.tookBack)}
        </>
      )}
      <Message kind="error" text={error} />
      <Message kind="ok" text={notice} />
    </div>
  );
}

export function ListingCard({
  watch,
  listing,
  listings,
  onChanged,
  archived,
}: {
  watch: WatchView;
  listing: WatchListingView;
  /** Every listing of the page. */
  listings: readonly WatchListingView[];
  onChanged: () => void;
  archived: boolean;
}) {
  const watchId = watch.id;
  const [showHistory, setShowHistory] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // A button here can go away with what it ended: the focus stays on this listing.
  const headingRef = useRef<HTMLHeadingElement>(null);
  const hold = useFocusHeld(headingRef);
  const [busy, setBusy] = useState(false);
  const held = heldText(listing);
  const name = listingName(listing, listings);

  async function act(action: 'exclude' | 'track' | 'wrong-match' | 'unblock') {
    hold();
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
  const noAlert = noAlertHere(listing, watch);
  const refused = refusedText(listing, watch);
  const advice = versionAdvice(listing, watch);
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
      {refused !== null && <p className="msg warn">{refused}</p>}
      <ProductNumber
        watch={watch}
        listing={listing}
        name={name}
        onPress={hold}
        onChanged={onChanged}
      />
      {held !== null && <p className="msg warn">{held}</p>}
      {noAlert !== null && <p className="msg warn">{noAlert}</p>}
      <TrustPointsList reasons={listing.trustReasons ?? []} />
      {advice !== null && <p>{advice}</p>}
      <VariantLine
        watchId={watchId}
        listing={listing}
        name={name}
        onPress={hold}
        onChanged={onChanged}
        archived={archived}
      />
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
          <Button disabled={archived} closed={busy} about={name} onClick={() => act('exclude')}>
            {t.exclude}
          </Button>
        )}
        {(listing.role !== 'tracked' || held !== null) && (
          <Button disabled={archived} closed={busy} about={name} onClick={() => act('track')}>
            {held === null ? t.track : t.alertToo}
          </Button>
        )}
        <Button disabled={archived} closed={busy} about={name} onClick={() => act('wrong-match')}>
          {t.wrongMatch}
        </Button>
        {(listing.gone || listing.blocked) && (
          <Button disabled={archived} closed={busy} about={name} onClick={() => act('unblock')}>
            {t.unblock}
          </Button>
        )}
        <Button about={name} onClick={() => setShowHistory((s) => !s)}>
          {showHistory ? t.hideHistory : t.history}
        </Button>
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
  /** What was last said of a Save of the rules: it goes when the next one begins. */
  const rulesSaid = useRef<string>(t.rulesSaved);
  /** Counts the reads of the page: an answer that a later read overtook is not shown. */
  const newest = useRef(0);
  // Archiving takes its button away, and switches the others off.
  const heading = useRef<HTMLHeadingElement>(null);
  const hold = useFocusHeld(heading);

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
    hold();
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
    hold();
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
  const alerts = watchAlertsText(watch, listings);
  return (
    <section>
      <button type="button" onClick={onBack}>
        {t.back}
      </button>
      <h1 ref={heading} tabIndex={-1}>
        {isHttpUrl(watch.input) ? <ExternalLink href={watch.input} /> : watch.input}
      </h1>
      <div className="chips">
        <span className={`badge ${watch.status === 'active' ? '' : 'warn'}`}>
          <WordedText value={worded(t.status, watch.status, t.statusUnknown)} />
        </span>
        <NoShopReadable watch={watch} />
        <LookupLine watch={watch} />
      </div>
      <Message kind={alerts?.kind ?? 'muted'} text={alerts?.text ?? null} />
      <ReferenceLine watch={watch} />
      <p className="muted">
        {t.counts(watch.counts.tracked, watch.counts.candidate, watch.counts.excluded)}
      </p>
      <div className="actions">
        <Button className="primary" disabled={archived} closed={busy} onClick={checkNow}>
          {busy ? t.checking : t.checkNow}
        </Button>
        {(watch.status === 'active' || watch.status === 'paused') && (
          // One button that turns, so that the focus stays on it.
          <Button
            closed={busy}
            onClick={() =>
              run(() => request('PATCH', `/watches/${id}`, { paused: watch.status === 'active' }))
            }
          >
            {watch.status === 'active' ? t.pause : t.resume}
          </Button>
        )}
        {!archived && (
          <Button
            closed={busy}
            onClick={() => {
              if (window.confirm(t.archiveConfirm)) {
                void run(() => request('DELETE', `/watches/${id}`, {}));
              }
            }}
          >
            {t.archive}
          </Button>
        )}
      </div>
      <Message kind="error" text={error} />
      <Message kind="ok" text={notice} />
      <Rules
        key={watch.id}
        watch={watch}
        listings={listings}
        marketCurrency={marketCurrency}
        onSave={() => {
          hold();
          const last = rulesSaid.current;
          setNotice((now) => (now === last ? null : now));
        }}
        onSaved={(saved, said) => {
          rulesSaid.current = said;
          setNotice(said);
          setDetail((now) => (now === null ? now : { ...now, watch: saved }));
          void load();
        }}
        onStale={load}
      />
      <h2>{t.listingsTitle}</h2>
      {listings.length === 0 && <p className="muted">{t.noListings}</p>}
      {sortListings(listings).map((l) => (
        <ListingCard
          key={l.listingId}
          watch={watch}
          listing={l}
          listings={listings}
          onChanged={load}
          archived={archived}
        />
      ))}
    </section>
  );
}
