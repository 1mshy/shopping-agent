// What is said of a watch no alert can come from (S§5.8 "The view", S§5.12 Watches): on its page, on
// a listing's card and in the list. The server decides it (`alerts`); this only finds the words. The
// words never go further than what was last read, tell what ends by itself as such, and ask the
// person for something only where nothing else ends it.
import type {
  ListingAlerts,
  Money,
  WatchAlerts,
  WatchListingView,
  WatchView,
} from '@agentic-dasher/shared';
import { formatMoney } from '../money.ts';
import { t } from '../strings.ts';

type Followed = Pick<
  WatchListingView,
  'url' | 'variant' | 'currency' | 'alerts' | 'storeHost' | 'condition' | 'dropNotTold'
>;
type Watch = Pick<WatchView, 'alerts' | 'status' | 'input' | 'counts'>;

const notNew = (says: string) => t.notNewLabel[says] ?? t.notNewUnknown;

/**
 * What may help where a shop keeps to another currency than the watch's: a new watch of the same
 * link, which takes its currency afresh. It follows the link's own page in the version the link or
 * its first read named, so it is no help for any other listing: another page, a version the person
 * chose, or what a name found. Where that page was first priced in another currency than it is read
 * in now, a new watch could take that one again from the reads of the last 30 days. Null where the
 * link's own page is not so, or is not followed: such a listing has no `alerts`.
 */
function newWatch(watch: Watch, listings: readonly Followed[]): string | null {
  for (const { url, variant, currency, alerts } of listings) {
    if (url !== watch.input || variant?.chosenBy === 'person') continue;
    if (alerts?.can !== false || alerts.reason !== 'other_currency') continue;
    return currency === alerts.read
      ? t.noAlertNewWatch(alerts.read)
      : t.noAlertNewWatchLater(alerts.read, currency);
  }
  return null;
}

/** What a page says its goods are, beside a fall in price that is not told because of it. */
function saysNow(condition: string): string {
  if (condition === 'new') return 'new';
  return notNew(condition.startsWith('used') ? 'used' : condition);
}

/** The drops that the watch's rule finds and does not tell: a sentence for each listing, then what to do. */
function dropsNotTold(listings: readonly Followed[]): string | null {
  const money = (m: Money) => formatMoney(m.amountMinor, m.currency);
  const said = listings.flatMap(({ storeHost, condition, dropNotTold: drop }) =>
    drop ? [t.dropNotTold(storeHost, money(drop.price), money(drop.from), saysNow(condition))] : [],
  );
  return said.length === 0 ? null : [...said, t.dropNotToldNext].join(' ');
}

/** What the top of a watch's page says; null for a watch that can alert and kept no drop back. */
export function watchAlertsText(
  watch: Watch,
  listings: readonly Followed[],
): { readonly kind: 'warn' | 'muted'; readonly text: string } | null {
  const { alerts, counts } = watch;
  if (alerts.can === true) {
    const text = dropsNotTold(listings);
    return text === null ? null : { kind: 'warn', text };
  }
  if (alerts.can === null) return { kind: 'muted', text: t.alertsNotKnown };
  // A paused watch comes to a warning only for its rules: mending them does not resume it.
  const paused = watch.status === 'paused' ? t.noAlert.paused : null;
  const warn = (...said: (string | null)[]) => ({
    kind: 'warn' as const,
    text: [...said, paused].filter((s) => s !== null).join(' '),
  });
  switch (alerts.reason) {
    case 'paused':
    case 'archived':
      return { kind: 'muted', text: t.noAlert[alerts.reason] };
    case 'condition':
      return warn(t.noAlertCondition(notNew(alerts.says)));
    case 'target_currency':
      return warn(t.noAlertTargetCurrency(alerts.target, alerts.watch));
    case 'other_currency':
      return warn(
        t.noAlertOtherCurrency(alerts.read, alerts.watch),
        newWatch(watch, listings) ?? t.noAlertWait(alerts.watch),
      );
    case 'nothing_followed':
      return warn(t.noAlertNothingFollowed(counts.candidate + counts.excluded > 0));
    case 'each_listing':
      return warn(t.noAlert.each_listing, newWatch(watch, listings));
    default:
      return warn(t.noAlert[alerts.reason]);
  }
}

/**
 * Why no alert comes of one followed listing, where nothing else on its card says so (a gone page, a
 * blocked store, another product number and a condition not asked for do) and the top of the page did not say it of the
 * whole watch. Nothing on a paused or an archived watch: nothing is read for it, so no read ends
 * anything, and an archived one's listings cannot be changed.
 */
export function noAlertHere(
  listing: Pick<WatchListingView, 'alerts'>,
  { alerts: whole, status }: Pick<WatchView, 'alerts' | 'status'>,
): string | null {
  const own: ListingAlerts | null = listing.alerts;
  if (own === null || own.can !== false || status !== 'active') return null;
  if (whole.can === false && whole.reason === own.reason) return null;
  if (own.reason === 'other_currency') return t.noAlertHereCurrency(own.read, own.watch);
  if (own.reason === 'unconfirmed' || own.reason === 'marked_wrong') {
    return t.noAlertHere[own.reason];
  }
  return null;
}

/** The mark of a watch in the list; null for none: it can alert, it is not known, or it is stopped. */
export function noAlertMark(alerts: WatchAlerts): string | null {
  if (alerts.can !== false) return null;
  switch (alerts.reason) {
    case 'paused':
    case 'archived':
      return null;
    case 'condition':
      return t.noAlertMarkCondition(notNew(alerts.says));
    case 'target_currency':
      return t.noAlertMarkTargetCurrency(alerts.target, alerts.watch);
    case 'other_currency':
      return t.noAlertMarkOtherCurrency(alerts.read, alerts.watch);
    default:
      return t.noAlertMark[alerts.reason];
  }
}
