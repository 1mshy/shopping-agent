// What a suggestion's card shows and which of its buttons are offered (S§5.7 "Chat tools", "The
// card"), as plain functions of the door's card. Its sentence is the server's (`cardMessage`). `change` is
// rebuilt from today's rows, so it is read only while the suggestion is pending.
import type { ChatCardListing, ChatProposalCard, Money } from '@agentic-dasher/shared';
import type { TimeText } from '../listing-view.ts';
import { basisPointsToPercent, formatMoney } from '../money.ts';
import { t, worded } from '../strings.ts';
import { seenTitle } from './segments.ts';

const c = t.chat;

export interface CardListingView {
  readonly listingId: number;
  readonly title: string | null;
  readonly host: string;
  /** Store-written, like the title. */
  readonly variant: string | null;
  readonly currency: string;
  readonly gone: boolean;
}

export interface CardView {
  /** What the suggestion would do; null when that is not to be shown. */
  readonly kind: string | null;
  readonly until: string | null;
  /** The watch an update is about, as the person named it, or null. */
  readonly watchName: string | null;
  readonly listings: readonly CardListingView[];
  readonly facts: readonly { readonly name: string; readonly value: string }[];
  readonly notes: readonly string[];
  readonly watchId: number | null;
  readonly canConfirm: boolean;
  readonly canDismiss: boolean;
  /** What it says can change by itself. */
  readonly canLookAgain: boolean;
}

type Change = NonNullable<ChatProposalCard['change']>;
type Held = NonNullable<Change['wouldStore']>;

/**
 * Whether Confirm is offered: only when the card says that a confirmation would apply, and shows what
 * it would apply to. `stale` is not asked: it is one of the reasons `wouldRefuse` can hold.
 */
export function canConfirm(card: ChatProposalCard): boolean {
  const { state, wouldRefuse, change } = card;
  if (state !== 'pending' || wouldRefuse !== null || change === null) return false;
  if (change.wouldStore === null) return false;
  return change.kind === 'create_watch'
    ? change.listing !== null
    : change.now !== null && change.now.status !== 'archived';
}

const money = (m: Money) => formatMoney(m.amountMinor, m.currency);
const targetText = (m: Money | null) => (m === null ? c.noTarget : money(m));
const dropText = (bp: number | null) =>
  bp === null ? c.noDrop : c.dropAt(basisPointsToPercent(bp));

const HELD_FACTS: readonly (readonly [string, (h: Held) => string])[] = [
  [c.fact.target, (h) => targetText(h.targetPrice)],
  [c.fact.drop, (h) => dropText(h.dropBasisPoints)],
  [c.fact.restock, (h) => (h.restock ? c.yes : c.no)],
  [c.fact.checked, (h) => (h.paused ? c.paused : c.active)],
];

const listingView = (l: ChatCardListing): CardListingView => ({
  listingId: l.listingId,
  title: seenTitle(l.title),
  host: l.host,
  variant: seenTitle(l.variant),
  currency: l.currency === 'unknown' ? c.currencyNotKnown : c.pricedIn(l.currency),
  gone: l.gone,
});

/** `confirmable`: only then does anything here speak of what confirming would do. */
function createParts(change: Extract<Change, { kind: 'create_watch' }>, confirmable: boolean) {
  const { targetPrice, wouldStore, listing, watchThere, followedBy } = change;
  const store = confirmable ? wouldStore : null;
  const notes: string[] = [];
  if (listing === null) notes.push(c.listingNotYours);
  if (store !== null && watchThere !== null) {
    notes.push(c.changesNothing);
    const held = store.targetPrice;
    const same =
      held?.amountMinor === targetPrice?.amountMinor && held?.currency === targetPrice?.currency;
    if (targetPrice !== null && !same) notes.push(c.targetNotTaken(money(targetPrice)));
  }
  if (watchThere === null && followedBy.length > 0) {
    notes.push(c.alreadyFollowed);
    if (store !== null) notes.push(c.oneMoreWatch);
  }
  return {
    watchName: null,
    watchId: watchThere?.watchId ?? followedBy[0] ?? null,
    listings: listing === null ? [] : [listingView(listing)],
    facts:
      store === null
        ? [{ name: c.fact.suggestedTarget, value: targetText(targetPrice) }]
        : HELD_FACTS.map(([name, of]) => ({ name, value: of(store) })),
    notes,
  };
}

/** What was suggested, where nothing would be stored: only what the suggestion names. */
function suggestedFacts({ suggested }: Extract<Change, { kind: 'update_watch' }>) {
  const { paused, targetPrice } = suggested;
  const facts: { name: string; value: string }[] = [];
  if (targetPrice.change !== 'keep') {
    const price = targetPrice.change === 'set' ? targetPrice.price : null;
    facts.push({ name: c.fact.suggestedTarget, value: targetText(price) });
  }
  if (paused !== null) {
    facts.push({ name: c.fact.suggestedChecked, value: paused ? c.paused : c.active });
  }
  return facts;
}

function updateParts(change: Extract<Change, { kind: 'update_watch' }>, confirmable: boolean) {
  const { now, watchId } = change;
  const store = confirmable ? change.wouldStore : null;
  return {
    watchName: now === null ? null : seenTitle(now.name),
    watchId: now === null || now.status === 'archived' ? null : watchId,
    listings: now?.listings.map(listingView) ?? [],
    facts:
      now === null || store === null
        ? suggestedFacts(change)
        : HELD_FACTS.map(([name, of]) => {
            const [is, after] = [of(now), of(store)];
            return { name, value: is === after ? c.stays(is) : c.change(is, after) };
          }),
    notes: now !== null && now.listings.length === 0 ? [c.noListings] : [],
  };
}

export function cardView(card: ChatProposalCard, time: TimeText): CardView {
  const { state, change, applied, expiresAt } = card;
  const confirmable = canConfirm(card);
  const pending = state === 'pending';
  const shown = pending ? change : null;
  const parts =
    shown === null
      ? { watchName: null, watchId: null, listings: [], facts: [], notes: [] }
      : shown.kind === 'create_watch'
        ? createParts(shown, confirmable)
        : updateParts(shown, confirmable);
  return {
    kind: shown === null ? null : worded(c.cardKind, shown.kind, '').text,
    until: confirmable ? c.expires(time(expiresAt)) : null,
    ...parts,
    watchId: applied?.watchId ?? parts.watchId,
    canConfirm: confirmable,
    canDismiss: pending,
    canLookAgain: state === 'applying' || (pending && !confirmable),
  };
}

/**
 * The card's sentence: the server's, but for one that says "confirm this or dismiss it" on a card this
 * screen offers no Confirm for. No answer of the server's is known to do that.
 */
export function cardMessage(card: ChatProposalCard): string {
  const { state, wouldRefuse, message } = card;
  const askedInVain = state === 'pending' && wouldRefuse === null && !canConfirm(card);
  return askedInVain ? c.cannotConfirmHere : message;
}
