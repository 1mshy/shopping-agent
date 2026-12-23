// What a suggestion's card shows and which of its buttons are offered (S§5.7 "Chat tools", "The
// card"), as plain functions of the door's card. Its sentence is the server's (`cardMessage`). `change` is
// rebuilt from today's rows, so it is read only while the suggestion is pending. Where a target price
// is asked for, the amount is what the person types here: nothing is filled in for them, and each line
// says what confirming would store with the choice they have made, or that it is not chosen yet.
import type {
  ChatCardListing,
  ChatProposalCard,
  ConfirmProposalBody,
  Money,
} from '@agentic-dasher/shared';
import type { TimeText } from '../listing-view.ts';
import { basisPointsToPercent, exponentOf, formatMoney, parseAmount } from '../money.ts';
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

export interface Fact {
  readonly name: string;
  readonly value: string;
}

/** What the person has chosen and typed where a target price is asked for. */
export interface TargetInput {
  /** An amount, or the card's other choice: none on a new watch, the present one kept on a change. */
  readonly pick: 'amount' | 'none' | null;
  readonly text: string;
}
export const NOTHING_CHOSEN: TargetInput = { pick: null, text: '' };

/** The question about the target price, as the card draws it. */
export interface AskView extends TargetInput {
  /** The field's label, which names the currency. */
  readonly field: string;
  /** The form to type, shown beside the field at all times. */
  readonly form: string;
  /** The other choice. */
  readonly other: string;
  /** Why what is typed cannot be taken, or null. */
  readonly error: string | null;
}

export interface CardView {
  /** What the suggestion would do; null when that is not to be shown. */
  readonly kind: string | null;
  readonly until: string | null;
  /** The watch an update is about, as the person named it, or null. */
  readonly watchName: string | null;
  readonly listings: readonly CardListingView[];
  readonly facts: readonly Fact[];
  readonly notes: readonly string[];
  readonly watchId: number | null;
  /** Null where nothing is asked. */
  readonly ask: AskView | null;
  /** The label of Confirm: it repeats the amount as it was read. */
  readonly confirm: string;
  /** Confirm is offered; where something is asked it still waits for the answer (`chosenTarget`). */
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

/** What the card asks of the person about a target price; null where it offers no confirmation. */
const asksOf = (card: ChatProposalCard) => (canConfirm(card) ? (card.change?.asks ?? null) : null);

/** What a confirmation would say of the target price: undefined while nothing usable is chosen. */
type Choice = Money | null | undefined;

/** Read as it is typed or not at all: an amount that could be meant two ways is not guessed at. */
export function chosenTarget(card: ChatProposalCard, { pick, text }: TargetInput): Choice {
  const asks = asksOf(card);
  if (asks === null || pick === null) return undefined;
  if (pick === 'none') return null;
  const decimals = exponentOf(asks.currency);
  const amountMinor = decimals === null ? null : parseAmount(text, decimals);
  return amountMinor === null || amountMinor === 0
    ? undefined
    : { amountMinor, currency: asks.currency };
}

/** Whether the card has every answer it asks for. */
export const isAnswered = (card: ChatProposalCard, input: TargetInput): boolean =>
  asksOf(card) === null || chosenTarget(card, input) !== undefined;

/** The body of a confirmation: an answer about the target price exactly where one is asked for. */
export function confirmBody(card: ChatProposalCard, input: TargetInput): ConfirmProposalBody {
  const targetPrice = chosenTarget(card, input);
  return targetPrice === undefined ? {} : { targetPrice };
}

/** The target price the watch holds now, which the other choice on a change keeps. */
const presentTarget = (change: Change) =>
  change.kind === 'update_watch' ? (change.now?.targetPrice ?? null) : null;

/**
 * Whether two cards of one suggestion ask the same, so that what was chosen on one is still what the person meant on
 * the other: in one currency, with the same other choice.
 */
export function asksTheSame(a: ChatProposalCard, b: ChatProposalCard): boolean {
  const key = (card: ChatProposalCard) => {
    const asks = asksOf(card);
    if (asks === null || card.change === null) return null;
    const present = presentTarget(card.change);
    return [asks.currency, present?.amountMinor, present?.currency].join(' ');
  };
  return key(a) !== null && key(a) === key(b);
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

/**
 * What the watch would hold once confirmed with this choice, one text for each of `HELD_FACTS`; null
 * for one that the choice still to be made decides.
 */
function outcomes({ asks }: Change, store: Held, choice: Choice): readonly (string | null)[] {
  if (asks === null || choice === null) return HELD_FACTS.map(([, of]) => of(store));
  const withOne: Held = { ...asks.holds, targetPrice: choice ?? null };
  return HELD_FACTS.map(([name, of]) => {
    if (choice !== undefined) return of(withOne);
    return name !== c.fact.target && of(withOne) === of(store) ? of(store) : null;
  });
}

/** `confirmable`: only then does anything here speak of what confirming would do. */
function createParts(
  change: Extract<Change, { kind: 'create_watch' }>,
  confirmable: boolean,
  choice: Choice,
) {
  const { targetPrice, wouldStore, listing, watchThere, followedBy } = change;
  const store = confirmable ? wouldStore : null;
  const notes: string[] = [];
  if (listing === null) notes.push(c.listingNotYours);
  if (store !== null && watchThere !== null) {
    notes.push(c.changesNothing);
    if (targetPrice === 'ask') notes.push(c.targetNotAsked);
  }
  if (watchThere === null && followedBy.length > 0) {
    notes.push(c.alreadyFollowed);
    if (store !== null) notes.push(c.oneMoreWatch);
  }
  const after = store && outcomes(change, store, choice);
  return {
    watchName: null,
    watchId: watchThere?.watchId ?? followedBy[0] ?? null,
    listings: listing === null ? [] : [listingView(listing)],
    facts:
      after === null
        ? [
            {
              name: c.fact.suggestedTarget,
              value: targetPrice === 'ask' ? c.targetToType : c.noTarget,
            },
          ]
        : HELD_FACTS.map(([name], i) => ({
            name,
            value: after[i] ?? (name === c.fact.target ? c.targetNotChosen : c.dependsOnTarget),
          })),
    notes,
  };
}

/** What was suggested, where nothing would be stored: only what the suggestion names. */
function suggestedFacts({ suggested }: Extract<Change, { kind: 'update_watch' }>) {
  const { paused, targetPrice } = suggested;
  const facts: Fact[] = [];
  if (targetPrice !== 'keep') {
    const value = targetPrice === 'ask' ? c.targetToType : c.noTarget;
    facts.push({ name: c.fact.suggestedTarget, value });
  }
  if (paused !== null) {
    facts.push({ name: c.fact.suggestedChecked, value: paused ? c.paused : c.active });
  }
  return facts;
}

function updateParts(
  change: Extract<Change, { kind: 'update_watch' }>,
  confirmable: boolean,
  choice: Choice,
) {
  const { now, watchId } = change;
  const store = confirmable ? change.wouldStore : null;
  const then = store && outcomes(change, store, choice);
  return {
    watchName: now === null ? null : seenTitle(now.name),
    watchId: now === null || now.status === 'archived' ? null : watchId,
    listings: now?.listings.map(listingView) ?? [],
    facts:
      now === null || then === null
        ? suggestedFacts(change)
        : HELD_FACTS.map(([name, of], i) => {
            const [is, after] = [of(now), then[i] ?? null];
            if (after !== null)
              return { name, value: is === after ? c.stays(is) : c.change(is, after) };
            const open = name === c.fact.target ? c.changeNotChosen : c.changeDepends;
            return { name, value: open(is) };
          }),
    notes: now !== null && now.listings.length === 0 ? [c.noListings] : [],
  };
}

function askView(card: ChatProposalCard, input: TargetInput, choice: Choice): AskView | null {
  const asks = asksOf(card);
  if (asks === null || card.change === null) return null;
  const present = presentTarget(card.change);
  const decimals = exponentOf(asks.currency) ?? 0;
  const example = c.targetExample(decimals);
  const unread = input.pick === 'amount' && input.text.trim() !== '' && choice === undefined;
  return {
    pick: input.pick,
    text: input.text,
    field: c.targetField(asks.currency),
    form: c.targetForm(decimals, example),
    other:
      present !== null
        ? c.targetKeep(money(present))
        : card.change.kind === 'update_watch'
          ? c.targetKeepNone
          : c.targetNone,
    error: unread ? c.targetUnread(asks.currency, example) : null,
  };
}

function confirmLabel(card: ChatProposalCard, choice: Choice): string {
  if (choice === undefined || card.change === null) return c.confirm;
  if (choice !== null) return c.confirmWith(money(choice));
  const present = presentTarget(card.change);
  return present === null ? c.confirmWithNone : c.confirmKeeping(money(present));
}

/** What target price the watch held once a suggestion was carried out; null when not recorded. */
export function storedTarget(applied: ChatProposalCard['applied']): string | null {
  const target = applied?.target ?? null;
  if (target === null) return null;
  return target.price === null ? c.heldNoTarget : c.heldTarget(money(target.price));
}

export function cardView(
  card: ChatProposalCard,
  time: TimeText,
  input: TargetInput = NOTHING_CHOSEN,
): CardView {
  const { state, change, applied, expiresAt } = card;
  const confirmable = canConfirm(card);
  const choice = chosenTarget(card, input);
  const pending = state === 'pending';
  const shown = pending ? change : null;
  const parts =
    shown === null
      ? { watchName: null, watchId: null, listings: [], facts: [], notes: [] }
      : shown.kind === 'create_watch'
        ? createParts(shown, confirmable, choice)
        : updateParts(shown, confirmable, choice);
  return {
    kind: shown === null ? null : worded(c.cardKind, shown.kind, '').text,
    until: confirmable ? c.expires(time(expiresAt)) : null,
    ...parts,
    watchId: applied?.watchId ?? parts.watchId,
    ask: askView(card, input, choice),
    confirm: confirmLabel(card, choice),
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
