// What a message says (S§5.11, S§2.1): built by code from the engine's records the event names.
// Every figure is an observation's amount in integer minor units with its currency, written as a
// decimal by code (no conversion, S§2.2); the store is the listing's store host; the link is the
// listing's canonical URL. Plain text only. No model text, except the stored text of an `agent`
// event, which is passed through as plain text (its placeholder contract is Phase 2's, S§2.1). Text
// that is not the app's own loses its control characters and direction controls (plain-text.ts).
import { moneyToDecimal, titleConditionOf } from '@agentic-dasher/core';
import { type Database, schema } from '@agentic-dasher/db';
import {
  currencyMark,
  type Money,
  type NotificationEvent,
  type NotNew,
  type TrustTier,
} from '@agentic-dasher/shared';
import { and, eq } from 'drizzle-orm';
import {
  conditionHoldOf,
  conditionSaidBy,
  conditionSaidLast,
  notNewOf,
} from '../sweep/condition.ts';
import { CODE_ONLY_VERSIONS, identityOf } from '../sweep/identity.ts';
import { stderrLogger } from '../sweep/log.ts';
import {
  historyOf,
  type ListingRow,
  type ReadPoint,
  type StoreRow,
  sweepObservation,
  watchById,
} from '../sweep/rows.ts';
import type { AlertFacts, LaterRead, MessageLabel, NotifyMessage } from './adapters/types.ts';
import { plainText } from './plain-text.ts';

/**
 * Minor units and currency as text: `CA$449.99`, `JP¥1,500`, `HUF 1,240.50`. The currency is named
 * as the web pages name it (`currencyMark`) and the digits are written in English, whatever the
 * reader's language: a message has no locale. The exact decimal goes to Intl as a string, so no float
 * rounding happens on the way. Display only; never converted.
 */
export function formatMoney(money: Money): string {
  const decimal = moneyToDecimal(money);
  if (!decimal.ok) return `${money.amountMinor} (minor units, ${money.currency})`;
  const negative = decimal.value.startsWith('-');
  const amount = negative ? decimal.value.slice(1) : decimal.value;
  const places = amount.split('.')[1]?.length ?? 0;
  const digits = new Intl.NumberFormat('en', {
    minimumFractionDigits: places,
    maximumFractionDigits: places,
  }).format(amount as Intl.StringNumericLiteral);
  return `${negative ? '-' : ''}${currencyMark(money.currency)}${digits}`;
}

/** The listing link as a tap target: http(s) only, so a stored URL can never be a script link. */
function httpLink(url: string): string | null {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.href : null;
  } catch {
    return null;
  }
}

function clip(text: string, max: number): string {
  const flat = plainText(text).replace(/\s+/g, ' ').trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

const LABEL_TEXT: Record<MessageLabel, (host: string) => string> = {
  caution: (host) => `Caution: ${host} has a low trust rating. Check the store before buying.`,
  unconfirmed: () => 'Unconfirmed: this listing may not be the exact product you watch.',
};

/** The records a listing alert rests on, read by `loadAlertRecords`. */
export interface AlertRecords {
  readonly listingTitle: string;
  readonly listingUrl: string;
  readonly storeHost: string;
  readonly trustTier: TrustTier;
  readonly currency: string;
  readonly effective: number | null;
  readonly sticker: number | null;
  /** The observation's time. */
  readonly observedAt: string;
  /** What the listing said it was as of the observation, when not new (S§5.8). */
  readonly notNew: NotNew | null;
  /** What the listing's last read said, where it is later and says something else; for sending only. */
  readonly later?: Later;
}

interface Later extends Omit<LaterRead, 'fitsWatch'> {
  readonly gone: boolean;
  /** A price was read, and not in which currency. */
  readonly unproved: boolean;
  /** What the listing says it is where that holds it back from this watch (S§5.8). */
  readonly held: NotNew | null;
  /** The condition the words may name (`wordOf`). */
  readonly word: NotNew | 'new' | null;
}

function money(amount: number | null, currency: string): Money | null {
  if (amount === null || currency === 'unknown') return null;
  return { amountMinor: amount, currency: currency as Money['currency'] };
}

const laterFacts = (later: Later): LaterRead => ({
  price: later.price,
  availability: later.availability,
  condition: later.condition,
  fitsWatch: later.held === null,
  observedAt: later.observedAt,
});

/** Builds the facts of a listing alert; `caution` is added when the store's trust tier is caution. */
export function alertFacts(
  event: Extract<NotificationEvent, { watchId: number }>,
  records: AlertRecords,
  labels: readonly MessageLabel[],
): AlertFacts {
  const price = money(records.effective, records.currency);
  const stickerMoney = money(records.sticker, records.currency);
  const sticker =
    stickerMoney !== null && price !== null && stickerMoney.amountMinor > price.amountMinor
      ? stickerMoney
      : null;
  const all = new Set<MessageLabel>(labels);
  if (records.trustTier === 'caution') all.add('caution');
  return {
    watchId: event.watchId,
    listingId: event.listingId,
    observationId: event.observationId,
    listingTitle: plainText(records.listingTitle),
    listingUrl: records.listingUrl,
    storeHost: records.storeHost,
    price,
    sticker,
    observedAt: records.observedAt,
    ...(records.later === undefined ? {} : { laterRead: laterFacts(records.later) }),
    labels: (['caution', 'unconfirmed'] as const).filter((l) => all.has(l)),
  };
}

/**
 * Past this age at send time, a message no longer words the observation's price as current (finding
 * 7 of the review of 2026-11-25): a push retried for days must not say "Now 90.00" for a price read
 * days ago. The alert is still sent (S§2.11: every recorded alert is delivered); only its wording
 * changes, and every message states when the price was read.
 */
export const STALE_READ_AFTER_MS = 60 * 60 * 1000;

/** `2026-11-17 09:29 UTC`: the observation's time, to the minute, in UTC. */
function readTime(observedAt: string): string {
  return `${observedAt.slice(0, 10)} ${observedAt.slice(11, 16)} UTC`;
}

/** `5 hours`, `3 days`: whole hours below two days, whole days from there. */
function ageText(ms: number): string {
  const hours = Math.floor(ms / 3_600_000);
  if (hours < 48) return hours === 1 ? '1 hour' : `${hours} hours`;
  return `${Math.floor(ms / 86_400_000)} days`;
}

const NOT_NEW: Readonly<Record<NotNew | 'new', string>> = {
  ...{ new: 'new', open_box: 'open box', refurbished: 'refurbished' },
  ...{ used: 'used', for_parts: 'for parts or repair' },
};

/** Whether the later read's own price, or that it had one, is what the message leads with. */
const leadsWithPrice = (later: Later): boolean =>
  !later.gone &&
  later.availability !== 'out' &&
  later.held === null &&
  (later.price !== null || later.unproved);

/** Whether the later read said that the item is of another condition than the alert's was. */
const otherCondition = (said: Later['word'], own: NotNew | null): boolean =>
  said !== null && said !== (own ?? 'new');

/** What the later read said, in words true of it whatever its page stated (S§5.11). */
function laterWords(kind: keyof typeof HEADLINE, host: string, records: AlertRecords, l: Later) {
  const read = `at ${host} when read at ${readTime(l.observedAt)}`;
  if (l.gone) return `The page was gone at ${readTime(l.observedAt)}.`;
  if (l.availability === 'out') return `Not found in stock ${read}.`;
  if (l.held !== null)
    return `No price that fits this watch ${read}${l.word === null ? '' : `: last listed as ${NOT_NEW[l.word]}`}.`;
  // `unknown` can be a page on back order as well as one that says nothing: only that much is said.
  const stock = l.availability === 'in' ? '' : ', stock not confirmed';
  if (l.price !== null) {
    const { word } = l;
    const named =
      word !== null && otherCondition(word, records.notNew) ? ` (${NOT_NEW[word]})` : '';
    return `${formatMoney(l.price)}${named} ${read}${stock}.`;
  }
  if (kind === 'restock' && stock === '')
    return `In stock ${read}; ${l.unproved ? 'its price had no certain currency' : 'no price was found'}.`;
  return l.unproved
    ? `The price at ${host} had no certain currency when read at ${readTime(l.observedAt)}${stock}.`
    : `No price found ${read}${stock}.`;
}

/**
 * The body's first line where a later read said something else than the alert's: that read first,
 * since a lock screen shows only the start, then the alert's own as past (S§5.11, P2-S24).
 */
function laterLine(
  kind: keyof typeof HEADLINE,
  facts: AlertFacts,
  records: AlertRecords,
  later: Later,
  now: number,
): string {
  const { notNew } = records;
  const old = now - Date.parse(later.observedAt) > STALE_READ_AFTER_MS;
  const own = facts.price === null ? 'a read with no price' : formatMoney(facts.price);
  // The title's word is then the later read's, so the alert's own stands by its own price.
  const was =
    notNew !== null && leadsWithPrice(later) && later.word !== notNew
      ? ` (${NOT_NEW[notNew]})`
      : '';
  return `${laterWords(kind, facts.storeHost, records, later)}${old ? ' It may have changed since.' : ''} This alert was for ${own}${was}, read at ${readTime(facts.observedAt)}.`;
}

/**
 * The words before the listing's title. A `price_drop` event is any price alert (S§5.8): a target
 * reached fires on a price that never moved, or that rose, so its title says no drop.
 */
const HEADLINE = {
  price_drop: 'Price alert',
  restock: 'Back in stock',
  new_listing: 'New listing',
} as const;

/**
 * A restock is past where the listing was read as out of stock since, its page is gone, or it says it
 * is goods that the watch does not take. Stock that was only not confirmed ends nothing.
 */
function headline(kind: keyof typeof HEADLINE, { later }: AlertRecords): string {
  const over =
    later !== undefined && (later.gone || later.availability === 'out' || later.held !== null);
  return kind === 'restock' && over ? 'Was back in stock' : HEADLINE[kind];
}

/** The title of a listing alert. It names a condition other than new that the listing's own title,
 * as the message shows it, does not (S§5.8), whoever chose the listing. Where a later read's price
 * leads, the condition is what that read said; "new" is named only where the alert's was not. */
function alertTitle(kind: keyof typeof HEADLINE, records: AlertRecords): string {
  const { listingTitle, notNew, later } = records;
  const shown = clip(listingTitle, 100);
  const said = later !== undefined && leadsWithPrice(later) ? later.word : notNew;
  const named = said === null || titleConditionOf(shown) === said || (said === 'new' && !notNew);
  return `${headline(kind, records)}${named ? '' : ` (${NOT_NEW[said]})`}: ${shown}`;
}

/**
 * The message for an event. `records` is required for a listing alert and ignored otherwise. `now`
 * (epoch ms, the injected clock) is when the message is sent: a listing alert whose observation is
 * older than STALE_READ_AFTER_MS then is worded as a past read, never as the current price, and one
 * whose listing said something else since (`records.later`) leads with that later read. Without
 * `now` it is the feed's entry, read at any later time: it says what was read for the alert, never
 * what is so now, and leaves the link to `url`, which the feed shows beside the body.
 */
export function buildMessage(
  event: NotificationEvent,
  records: AlertRecords | null,
  labels: readonly MessageLabel[] = [],
  now?: number,
): NotifyMessage {
  const base = { eventKey: event.key, kind: event.kind, createdAt: event.createdAt };
  switch (event.kind) {
    case 'price_drop':
    case 'restock':
    case 'new_listing': {
      if (records === null)
        throw new Error(`event ${event.id}: the records of a listing alert are required`);
      const facts = alertFacts(event, records, labels);
      const lines: string[] = [];
      const where = facts.storeHost;
      const when = readTime(facts.observedAt);
      const ageMs = now === undefined ? null : now - Date.parse(facts.observedAt);
      const stale = ageMs !== null && ageMs > STALE_READ_AFTER_MS;
      const feed = ageMs === null ? ' when read for this alert' : '';
      const past =
        ageMs === null
          ? ''
          : ` when read at ${when}, ${ageText(ageMs)} before this message was sent`;
      if (now !== undefined && records.later !== undefined) {
        lines.push(laterLine(event.kind, facts, records, records.later, now));
      } else if (facts.price === null) {
        if (stale) {
          lines.push(
            event.kind === 'restock'
              ? `In stock at ${where}${past}; no price was read, and stock may have changed since.`
              : `At ${where}${past}; no price was read.`,
          );
        } else {
          lines.push(
            event.kind === 'restock'
              ? `In stock at ${where}${feed}; no price was read.`
              : `At ${where}${feed}; no price was read.`,
          );
          lines.push(`Read at ${when}`);
        }
      } else if (stale) {
        const price = formatMoney(facts.price);
        lines.push(
          event.kind === 'restock'
            ? `In stock at ${where} for ${price}${past}; stock and price may have changed since.`
            : `${price} at ${where}${past}; the price may have changed since.`,
        );
        if (facts.sticker !== null) lines.push(`Sticker price ${formatMoney(facts.sticker)}`);
      } else {
        const price = formatMoney(facts.price);
        lines.push(
          event.kind === 'restock'
            ? `In stock at ${where} for ${price}${feed}`
            : `${ageMs === null ? '' : 'Now '}${price} at ${where}${feed}`,
        );
        if (facts.sticker !== null) lines.push(`Sticker price ${formatMoney(facts.sticker)}`);
        lines.push(`Read at ${when}`);
      }
      for (const label of facts.labels) lines.push(LABEL_TEXT[label](where));
      const link = httpLink(facts.listingUrl);
      if (link !== null && ageMs !== null) lines.push(link);
      return {
        ...base,
        title: alertTitle(event.kind, records),
        body: lines.join('\n'),
        url: link,
        urgent: true,
        alert: facts,
      };
    }
    case 'recommendation':
      return {
        ...base,
        title: 'A new suggestion',
        body: 'A new card is waiting in your feed.',
        url: null,
        urgent: false,
        alert: null,
      };
    case 'agent':
      return {
        ...base,
        title: 'Message from your assistant',
        body: plainText(event.text),
        url: null,
        urgent: false,
        alert: null,
      };
    case 'system':
      return {
        ...base,
        title: 'Agentic Dasher',
        body: plainText(event.text),
        url: null,
        urgent: false,
        alert: null,
      };
  }
}

/** The clearly-labelled message a channel's Test button sends. No figure, no event. */
export function testMessage(channelName: string, at: string): NotifyMessage {
  return {
    eventKey: `test:${at}`,
    kind: 'test',
    createdAt: at,
    title: 'Agentic Dasher test',
    body: `This is a test message from Agentic Dasher for the channel "${clip(channelName, 60)}". If you can read it, the channel works. Nothing was bought or changed.`,
    url: null,
    urgent: false,
    alert: null,
  };
}

type ListingEvent = Extract<NotificationEvent, { watchId: number }>;

/** The sweep's own answer to whether it holds the listing back from the watch, as of the read. */
function heldFrom(
  db: Database,
  { watchId, listingId }: ListingEvent,
  of: { readonly listing: ListingRow; readonly store: StoreRow },
  upTo: ReadPoint | null,
): NotNew | null {
  const wl = schema.watchListing;
  const watch = watchById(db, watchId);
  const link = db.orm
    .select()
    .from(wl)
    .where(and(eq(wl.watchId, watchId), eq(wl.listingId, listingId)))
    .get();
  if (watch === undefined || link === undefined) return null;
  // The hold asks only whether a person confirmed the listing, which no matcher's version changes.
  const identity = identityOf(db, { ...of, watch, link, versions: CODE_ONLY_VERSIONS });
  return conditionHoldOf(db, { watch, link, listing: of.listing, identity }, upTo);
}

/**
 * The condition that words about the read may name: what it said itself, "new" only where nothing
 * else says that the listing is not. Of a listing held back, what it said last; null where that is
 * new: an older title still holds it, and it is not listed as that any more.
 */
function wordOf(
  db: Database,
  of: ListingRow,
  read: ReadPoint,
  said: Later['condition'],
  held: NotNew | null,
): Later['word'] {
  if (held === null) return said === 'new' && notNewOf(db, of, read) !== null ? null : said;
  const last = conditionSaidLast(db, of) ?? held;
  return last === 'new' ? null : last;
}

/**
 * What was last read of the listing, where that is later than the alert's read (by the time of each,
 * not the order of the rows) and says something else: another price, currency or condition, no price,
 * out of stock, a condition that the watch does not take, or the page gone since; for a restock also
 * stock not confirmed. The listing's and not the watch's: another watch's alert, or none, can have
 * told of it. Another product's read, made under a word that has ended, is not the listing's.
 */
function laterThan(
  db: Database,
  event: ListingEvent,
  { listing: of, store }: { readonly listing: ListingRow; readonly store: StoreRow },
  own: Pick<AlertRecords, 'effective' | 'currency' | 'observedAt' | 'notNew'>,
): Later | undefined {
  // A read that is stored takes `goneAt` away, so one that stands is later than every read.
  if (of.goneAt !== null && of.goneAt > own.observedAt) {
    const held = heldFrom(db, event, { listing: of, store }, null);
    const none = {
      price: null,
      availability: 'unknown',
      condition: null,
      unproved: false,
      word: null,
    } as const;
    return { ...none, observedAt: of.goneAt, gone: true, held };
  }
  const [last] = historyOf(db, of.id, { sinceIso: own.observedAt, upTo: null, limit: 1 });
  if (last === undefined || last.observedAt <= own.observedAt) return undefined;
  const price = money(last.effective, last.currency);
  const was = money(own.effective, own.currency);
  const same = price?.amountMinor === was?.amountMinor && price?.currency === was?.currency;
  const { availability, observedAt } = last;
  const condition = conditionSaidBy(db, of, last);
  const held = heldFrom(db, event, { listing: of, store }, last);
  const word = wordOf(db, of, last, condition, held);
  const stock = availability === 'in' || (availability === 'unknown' && event.kind !== 'restock');
  if (same && stock && held === null && !otherCondition(word, own.notNew)) return undefined;
  // Such a read always has the figures found, unless it is out of stock: the table takes no other.
  const unproved = last.currency === 'unknown';
  return { price, availability, condition, observedAt, gone: false, unproved, held, word };
}

/**
 * `laterThan`, or none where what is stored of the listing since cannot be judged, such as a verdict
 * row that does not parse: the alert is then sent in the words of its own read, as if nothing had
 * been read since, and a log line says so, by ids and the error's name: its message can quote a row.
 */
function laterOrNone(...[db, event, of, own]: Parameters<typeof laterThan>): Later | undefined {
  try {
    return laterThan(db, event, of, own);
  } catch (error) {
    stderrLogger({
      ...{ source: 'notify', level: 'error', event: 'later_read_not_judged' },
      at: new Date().toISOString(),
      ...{ eventId: event.id, watchId: event.watchId, listingId: event.listingId },
      error: error instanceof Error ? error.name : typeof error,
    });
    return undefined;
  }
}

/**
 * Reads the listing, its store and the observation a listing alert names; `to send`, also what was
 * read of the listing since. The feed's entry says what was read for the alert, whatever came later.
 */
export function loadAlertRecords(db: Database, event: ListingEvent, use?: 'to send'): AlertRecords {
  const { listing, store, priceObservation } = schema;
  const row = db.orm
    .select({
      listingTitle: listing.title,
      listingUrl: listing.urlCanonical,
      storeHost: store.host,
      trustTier: store.trustTier,
      currency: priceObservation.currency,
      effective: priceObservation.effective,
      sticker: priceObservation.sticker,
      observedAt: priceObservation.observedAt,
      listing,
      store,
    })
    .from(priceObservation)
    .innerJoin(listing, eq(listing.id, priceObservation.listingId))
    .innerJoin(store, eq(store.id, listing.storeId))
    .where(and(eq(priceObservation.id, event.observationId), sweepObservation()))
    .get();
  if (row === undefined) throw new Error(`event ${event.id}: its observation is missing`);
  const { listing: of, store: at, ...records } = row;
  const read = { id: event.observationId, observedAt: row.observedAt };
  const own = { ...records, notNew: notNewOf(db, of, read) };
  const later =
    use === 'to send' ? laterOrNone(db, event, { listing: of, store: at }, own) : undefined;
  return { ...own, ...(later === undefined ? {} : { later }) };
}
