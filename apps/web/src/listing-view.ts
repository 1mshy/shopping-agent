// What a watch's listing card and its history say, as plain functions of the API's view (S§5.12
// Watches), so the wording and the money rules are tested without a browser. The components in
// views/ only lay these out. Money is shown in the listing's own currency only: nothing here
// converts, relabels or picks a "current" price from another currency (S§2.2).
import type {
  HistoryPoint,
  ListingCurrency,
  ListingPriceRead,
  WatchListingView,
  WatchView,
} from '@agentic-dasher/shared';
import { formatMoney } from './money.ts';
import { t, type Worded, worded } from './strings.ts';

/** An amount in minor units with its currency, as the server's answers hold one. */
interface Amount {
  readonly amountMinor: number;
  readonly currency: string;
}

/** Formats a timestamp for display (ui.tsx `formatTime` in the app; a fixed one in tests). */
export type TimeText = (iso: string) => string;

const ROLE_ORDER: Readonly<Record<string, number>> = { tracked: 0, candidate: 1, excluded: 2 };

/** Followed listings first, then suggested ones, then those no longer followed; stable within. */
export function sortListings<T extends { readonly role: string }>(listings: readonly T[]): T[] {
  const rank = (l: T) => ROLE_ORDER[l.role] ?? 3;
  return listings
    .map((listing, i) => ({ listing, i }))
    .sort((a, b) => rank(a.listing) - rank(b.listing) || a.i - b.i)
    .map((x) => x.listing);
}

/** A page's path on its store (`/products/acme-zx100`), to tell two pages of one store apart. */
export function pagePath(url: string): string {
  try {
    const u = new URL(url);
    return `${u.pathname}${u.search}`;
  } catch {
    return url;
  }
}

export interface ListingHeading {
  /** The store's title for the product, or the page's path while no read has named it. */
  readonly title: string;
  /** The followed version's label, when the listing follows one. */
  readonly version: string | null;
  readonly path: string;
}

export function listingHeading(
  l: Pick<WatchListingView, 'title' | 'url' | 'variant'>,
): ListingHeading {
  const path = pagePath(l.url);
  return {
    title: l.title.trim() !== '' ? l.title : path,
    version: l.variant?.label ?? null,
    path,
  };
}

type Named = Pick<WatchListingView, 'title' | 'url' | 'variant' | 'storeHost'>;

/**
 * What a listing's buttons say they act on: its title, its version and its store, as its card shows
 * them, and the page's path where another listing of the page has all of these too.
 */
export function listingName(l: Named, all: readonly Named[]): string {
  const name = (x: Named, more = '') => {
    const { title, version } = listingHeading(x);
    return [title, version, `${x.storeHost}${more}`].filter((s) => s !== null).join(', ');
  };
  const own = name(l);
  return all.filter((x) => name(x) === own).length > 1 ? name(l, listingHeading(l).path) : own;
}

/** Gone, or no longer followed: what the card shows of it are past facts, never "current". */
export function isPast(l: Pick<WatchListingView, 'gone' | 'role'>): boolean {
  return l.gone !== null || l.role === 'excluded';
}

export type PriceShown =
  | { readonly kind: 'none'; readonly note: string }
  | {
      readonly kind: 'current' | 'stale' | 'past';
      readonly read: ListingPriceRead;
      readonly note: string;
    };

/** The listing's price, in its own currency, with its freshness in words. */
export function priceShown(
  l: Pick<
    WatchListingView,
    'price' | 'freshness' | 'gone' | 'role' | 'currency' | 'otherCurrencyRead'
  >,
  time: TimeText,
): PriceShown {
  if (l.price === null || l.freshness === 'none') {
    // Only a read in another currency so far: say which currency has no price yet.
    const other = l.otherCurrencyRead !== null && l.otherCurrencyRead !== undefined;
    const note =
      other && l.currency !== 'unknown' && l.currency !== undefined
        ? t.freshNoneIn(l.currency)
        : t.freshNone;
    return { kind: 'none', note };
  }
  const when = time(l.price.observedAt);
  if (isPast(l)) return { kind: 'past', read: l.price, note: t.freshPast(when) };
  if (l.freshness === 'current')
    return { kind: 'current', read: l.price, note: t.freshCurrent(when) };
  return { kind: 'stale', read: l.price, note: t.freshStale(when) };
}

/**
 * The sentence for a newest read in another currency than the listing's: which currency, the
 * figure, when, that it is not compared, and where the listing's own price stands. Null when the
 * newest priced read is in the listing's currency.
 */
export function otherCurrencyText(
  l: Pick<WatchListingView, 'currency' | 'price' | 'otherCurrencyRead'>,
  time: TimeText,
): string | null {
  const other = l.otherCurrencyRead;
  if (other === null || other === undefined || l.currency === 'unknown') return null;
  const amount = other.effective ?? other.sticker;
  if (amount === null) return null;
  const own = l.currency;
  const first = t.otherCurrencyRead(
    amount.currency,
    formatMoney(amount.amountMinor, amount.currency),
    time(other.observedAt),
    own,
  );
  return `${first} ${l.price === null ? t.otherCurrencyNoOwn(own) : t.otherCurrencyOwnBelow(own)}`;
}

/**
 * Why no alert comes of a followed listing that says it is not new, on a watch that does not ask for
 * that (S§5.8); null for any other. The person can ask for its alerts too. Where its page states new
 * or nothing, as the card's Condition line says, only its title or its version can have said so.
 */
export function heldText(l: Pick<WatchListingView, 'alerts' | 'condition'>): string | null {
  const { alerts } = l;
  if (!alerts || alerts.can || alerts.reason !== 'condition') return null;
  const byPage = l.condition !== 'new' && l.condition !== 'unknown';
  return t.conditionHeld(t.notNewLabel[alerts.says] ?? t.notNewUnknown, byPage);
}

/**
 * What a followed listing's card says where the last read was answered by something else than its
 * product (S§5.8 "Another product at the listing's address"): what was found, that no alert comes of
 * it, and what helps, where something does. Gone with the next good read, which clears `lastError`.
 * Null for any other failure, and on a paused or an archived watch, for which nothing is read.
 */
export function refusedText(
  l: Pick<WatchListingView, 'role' | 'lastError'>,
  watch: Pick<WatchView, 'status'>,
): string | null {
  if (l.role !== 'tracked' || l.lastError === null || watch.status !== 'active') return null;
  return Object.hasOwn(t.refused, l.lastError) ? (t.refused[l.lastError] as string) : null;
}

/**
 * What helps where the last read found no version that is surely the one followed (S§5.2): to choose it on
 * the card, where that read saw the variants the card offers (an older read's can be gone), else at the
 * link. Null for any other failure, and where nobody follows the listing or nothing is read for it.
 */
export function versionAdvice(
  l: Pick<WatchListingView, 'role' | 'lastError' | 'lastReadAt' | 'variant'>,
  watch: Pick<WatchView, 'status'>,
): string | null {
  if (l.role !== 'tracked' || watch.status !== 'active') return null;
  if (l.lastError !== 'variant_not_found') return null;
  const offered = l.variant !== null && l.variant.choices.length > 0;
  return offered && l.variant.seenAt === l.lastReadAt
    ? t.versionAdvice.choose
    : t.versionAdvice.open;
}

/**
 * What goes with the button "This is still my product" (S§5.8 "Another product at the listing's
 * address"): the number the last read was refused for, which the press sends back, and the words
 * beside it. Null where there is no such number to take, or nothing would be read: only beside
 * `refusedText`.
 */
export function productOffer(
  l: Pick<WatchListingView, 'role' | 'lastError' | 'product'>,
  watch: Pick<WatchView, 'status'>,
): { readonly to: string; readonly hint: string } | null {
  const to = l.product?.refused ?? null;
  if (to === null || l.lastError === null || refusedText(l, watch) === null) return null;
  const { offer } = t.product;
  return Object.hasOwn(offer, l.lastError) ? { to, hint: offer[l.lastError] as string } : null;
}

/**
 * That a person said so, and when, for as long as it holds; on a listing followed by an active watch
 * also how to take it back, and the number that does. Null where nobody did.
 */
export function takenText(
  l: Pick<WatchListingView, 'role' | 'lastError' | 'product' | 'variant'>,
  watch: Pick<WatchView, 'status'>,
  time: TimeText,
): { readonly text: string; readonly back: string | null } | null {
  const taken = l.product?.taken ?? null;
  if (taken === null) return null;
  const said = [t.product.taken(time(taken.at))];
  const active = l.role === 'tracked' && watch.status === 'active';
  // A version made again has a new number too, and no read finds the one followed (S§5.2). Such a read
  // is `variant_not_found` since P2-W7, and `versionAdvice` says what helps; one stored before is
  // `no_price`.
  if (active && l.variant !== null && l.lastError === 'no_price') said.push(t.product.versions);
  if (active) said.push(t.product.takeBackHint);
  return { text: said.join(' '), back: active ? taken.before : null };
}

/**
 * That such a word ended by itself, when and why; where the page offers to say it again
 * (`productOffer`), also how that one would end. Null where none did, or it is long past (the server
 * decides: `ListingProductNumber.ended`).
 */
export function endedText(
  l: Pick<WatchListingView, 'role' | 'lastError' | 'product'>,
  watch: Pick<WatchView, 'status'>,
  time: TimeText,
): string | null {
  const ended = l.product?.ended ?? null;
  if (ended === null) return null;
  const said = t.product.ended(time(ended));
  return productOffer(l, watch) === null ? said : `${said} ${t.product.sayAgain}`;
}

/**
 * Said beside a target price that the last price read already meets, so that its first alert is no
 * surprise (S§5.8: a target fires when it is reached, moved or not). `target` is what is typed, in
 * the currency it would be saved in. Only a price that an alert would compare with it counts: of a
 * followed listing whose page is there, of a store that is not blocked, not held because it is not
 * new, in that currency. It does not say that an alert can follow: none does of a listing that is
 * not confirmed to be this product (S§5.4). Null for nothing to say.
 */
export function atTargetText(
  watch: Pick<WatchView, 'status'>,
  listings: readonly Pick<
    WatchListingView,
    | 'role'
    | 'gone'
    | 'trustTier'
    | 'alerts'
    | 'condition'
    | 'price'
    | 'otherCurrencyRead'
    | 'availability'
    | 'storeHost'
  >[],
  target: Amount | null,
): string | null {
  if (target === null || watch.status === 'archived') return null;
  const met = listings
    .flatMap((l) => {
      const price = l.price?.effective ?? null;
      const compared =
        l.role === 'tracked' &&
        l.gone === null &&
        l.trustTier !== 'blocked' &&
        heldText(l) === null &&
        l.otherCurrencyRead === null &&
        price !== null &&
        price.currency === target.currency &&
        price.amountMinor > 0 &&
        price.amountMinor <= target.amountMinor;
      return compared ? [{ host: l.storeHost, price, inStock: l.availability === 'in' }] : [];
    })
    .sort(
      (a, b) => Number(b.inStock) - Number(a.inStock) || a.price.amountMinor - b.price.amountMinor,
    )[0];
  if (met === undefined) return null;
  return t.targetAlreadyMet(met.host, formatMoney(met.price.amountMinor, met.price.currency));
}

/**
 * What "Check now" did for the watch it was pressed on, from the `watch` of the server's answer to
 * `POST /api/refresh` (apps/server watches/routes.ts `WatchRefreshState`). Its time is the server's
 * and is only shown, never compared with this browser's clock.
 */
export function checkNowText(watch: unknown, time: TimeText): string {
  const { state, nextCheckAt } = (watch ?? {}) as { state?: unknown; nextCheckAt?: unknown };
  if (state === 'not_due') {
    return t.checkNotDue(typeof nextCheckAt === 'string' ? time(nextCheckAt) : null);
  }
  return typeof state === 'string' && Object.hasOwn(t.checkState, state)
    ? (t.checkState[state] as string)
    : t.checkAsked;
}

/** Whether the page is worth reading again shortly: a listing is due, or may be being read. */
export function checkUnderWay(watch: unknown): boolean {
  const { state } = (watch ?? {}) as { state?: unknown };
  return state === 'due' || state === 'being_checked_or_soon';
}

/**
 * Availability in words. It is a present fact only when the listing's latest read told it (a
 * followed listing whose latest read did not fail); otherwise (gone, unfollowed, failing reads, or
 * a later read that did not say) it is the last read's, with its date.
 */
export function availabilityText(
  l: Pick<
    WatchListingView,
    'availability' | 'availabilityAt' | 'gone' | 'role' | 'consecutiveErrors' | 'lastReadAt'
  >,
  time: TimeText,
): Worded {
  const label = worded(t.availabilityLabel, l.availability, t.availabilityUnknownCode);
  if (l.availability === 'unknown' || !l.availabilityAt) return label;
  const current = !isPast(l) && l.consecutiveErrors === 0 && l.availabilityAt === l.lastReadAt;
  if (current) return label;
  return { ...label, text: t.availabilityKnownAt(label.text, time(l.availabilityAt)) };
}

/** Whether the card says anything about condition: only once a read has produced an observation. */
export function showsCondition(l: Pick<WatchListingView, 'lastObservedAt'>): boolean {
  return l.lastObservedAt !== null && l.lastObservedAt !== undefined;
}

/** Gone reads not (yet) confirmed, in a sentence; null when there are none or it is confirmed gone. */
export function goneRunText(
  l: Pick<WatchListingView, 'gone' | 'goneRun'>,
  time: TimeText,
): string | null {
  const run = l.goneRun;
  if (l.gone !== null || run === null || run === undefined) return null;
  // What the view knows: N reads since a date, not confirmed, still read. The confirmation rule is
  // the sweep's and is not restated (the run may already meet it while held).
  const reason = run.reason === null ? null : (t.goneReason[run.reason] ?? null);
  const line = t.goneRunLine(run.reads, time(run.since), reason);
  return run.storeWide ? `${line} ${t.goneStoreWide}` : line;
}

/** How long ago a date was, in whole years, else months, else days. */
export function ageText(fromIso: string, nowMs: number): { text: string; underAYear: boolean } {
  const from = new Date(fromIso);
  const now = new Date(nowMs);
  let months =
    (now.getUTCFullYear() - from.getUTCFullYear()) * 12 + now.getUTCMonth() - from.getUTCMonth();
  if (now.getUTCDate() < from.getUTCDate()) months -= 1;
  if (months >= 12) return { text: t.ago.years(Math.floor(months / 12)), underAYear: false };
  if (months >= 1) return { text: t.ago.months(months), underAYear: true };
  const days = Math.max(0, Math.floor((nowMs - from.getTime()) / 86_400_000));
  return { text: t.ago.days(days), underAYear: true };
}

export interface TrustPoints {
  /** Facts in the store's favour. */
  readonly reassurances: readonly string[];
  /** Facts the person should weigh before buying; a reason this screen does not know is one. */
  readonly cautions: readonly string[];
}

const STOREFRONT: Readonly<Record<string, { text: string; caution: boolean }>> = {
  'Storefront links to a returns policy': { text: t.trustReason.returnsPolicy, caution: false },
  'Storefront links to an imprint or legal notice': { text: t.trustReason.imprint, caution: false },
  'Storefront displays a postal address': { text: t.trustReason.postalAddress, caution: false },
  'Storefront states prepayment only': { text: t.trustReason.prepaymentOnly, caution: true },
};

/**
 * The store's trust reasons (written by the store directory: look-alike, RDAP, storefront facts,
 * Tranco) in words, split into what speaks for the store and what to check. A domain registered
 * less than a year ago is a point to check.
 */
export function trustPoints(reasons: readonly string[], nowMs: number): TrustPoints {
  const reassurances: string[] = [];
  const cautions: string[] = [];
  for (const reason of reasons) {
    const storefront = STOREFRONT[reason];
    if (storefront !== undefined) {
      (storefront.caution ? cautions : reassurances).push(storefront.text);
      continue;
    }
    const resembles = /^Hostname resembles known storefront (\S+)$/.exec(reason);
    if (resembles) {
      cautions.push(t.trustReason.resembles(resembles[1] as string));
      continue;
    }
    const registered = /^RDAP lists \S+ as registered on (\d{4}-\d{2}-\d{2}) \(UTC\)$/.exec(reason);
    if (registered) {
      const date = registered[1] as string;
      const age = ageText(`${date}T00:00:00Z`, nowMs);
      if (age.underAYear) cautions.push(t.trustReason.registeredRecently(age.text, date));
      else reassurances.push(t.trustReason.registered(age.text, date));
      continue;
    }
    if (/^RDAP provides no registration date for \S+$/.test(reason)) {
      cautions.push(t.trustReason.noRegistrationDate);
      continue;
    }
    const tranco = /^\S+ is in the Tranco top 1M \(rank (\d+), list (\S+) of (\S+)\)$/.exec(reason);
    if (tranco) {
      reassurances.push(
        t.trustReason.tranco(tranco[1] as string, tranco[2] as string, tranco[3] as string),
      );
      continue;
    }
    cautions.push(reason);
  }
  return { reassurances, cautions };
}

export interface HistoryLine {
  /** The line's currency: the listing's own, or while unknown the newest priced read's. */
  readonly currency: string | null;
  /** Priced points in that currency, oldest first. */
  readonly line: readonly HistoryPoint[];
  /** Every point in that currency (an out-of-stock read too), for the chart. */
  readonly chartPoints: readonly HistoryPoint[];
  /** Priced points in any other currency: left out of the line and counted. */
  readonly otherCurrency: number;
  readonly latest: HistoryPoint | null;
}

/** The price line of a listing's history: drawn in the listing's own currency, never another. */
export function historyLine(
  points: readonly HistoryPoint[],
  listingCurrency: ListingCurrency | null | undefined,
): HistoryLine {
  const priced = points.filter((p) => p.effective !== null && p.currency !== 'unknown');
  const currency =
    listingCurrency !== null && listingCurrency !== undefined && listingCurrency !== 'unknown'
      ? listingCurrency
      : (priced.at(-1)?.currency ?? null);
  const line = priced.filter((p) => p.currency === currency);
  return {
    currency,
    line,
    chartPoints: points.filter((p) => p.currency === currency),
    otherCurrency: priced.length - line.length,
    latest: line.at(-1) ?? null,
  };
}

/**
 * The lowest price a listing was read at, today's included, and what it is called. The deal verdict
 * keeps today's price out of its `lowestRecorded` (it judges today against the past), so the lower
 * of the two is shown. Neither is of a read that said out of stock, so the latest price beside it can
 * be lower, when its read said so: the words say which reads count. It is called in stock where any
 * read at that price said so. Null while there is no earlier price to compare: the latest price says
 * it all.
 */
export function lowestShown(
  verdict: {
    readonly today: { readonly price: Amount } | null;
    readonly lowestRecorded: { readonly price: Amount } | null;
  } | null,
  points: readonly Pick<HistoryPoint, 'effective' | 'currency' | 'availability'>[],
): { readonly label: string; readonly price: Amount } | null {
  const earlier = verdict?.lowestRecorded ?? null;
  if (verdict === null || earlier === null) return null;
  const { currency } = earlier.price;
  const low = Math.min(
    earlier.price.amountMinor,
    verdict.today?.price.amountMinor ?? Number.POSITIVE_INFINITY,
  );
  const inStock = points.some(
    (p) => p.effective === low && p.currency === currency && p.availability === 'in',
  );
  return {
    label: inStock ? t.lowestInStock : t.lowestNotOut,
    price: { amountMinor: low, currency },
  };
}

/** The least room a chart leaves beside its line, and what the ticks take of it (CSS pixels). */
const GUTTER_MIN = 50;
const GUTTER_TICKS = 15;

/** The room for a chart's price labels: as wide as the longest, so none is cut (S§2.2). */
export function chartGutter(
  labels: readonly string[] | null,
  widthOf: (label: string) => number,
): number {
  const widest = Math.max(0, ...(labels ?? []).map(widthOf));
  return Math.max(GUTTER_MIN, Math.ceil(widest) + GUTTER_TICKS);
}

/** A refused verdict in words: the server's own sentence when it gives one, else by its code. */
export function verdictRefusalText(refusal: unknown): Worded {
  if (refusal !== null && typeof refusal === 'object') {
    const r = refusal as { message?: unknown; code?: unknown };
    if (typeof r.message === 'string' && r.message !== '') return { text: r.message, code: null };
    if (typeof r.code === 'string')
      return worded(t.verdictRefusal, r.code, t.verdictRefusalUnknown);
  }
  if (typeof refusal === 'string')
    return worded(t.verdictRefusal, refusal, t.verdictRefusalUnknown);
  return { text: t.verdictRefusalUnknown, code: null };
}
