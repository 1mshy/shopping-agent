import { CHAT_PROPOSAL_STATES } from '@agentic-dasher/shared';
import { describe, expect, it } from 'vitest';
import { t } from '../strings.ts';
import { cardView } from './card.ts';
import {
  asGiven,
  card,
  cardListing,
  createChange,
  ELEVEN,
  HELD,
  updateChange,
} from './fixtures.ts';

const c = t.chat;
const view = (over: Parameters<typeof card>[0] = {}) => cardView(card(over), asGiven);
const cad = (amountMinor: number) => ({ amountMinor, currency: 'CAD' }) as const;
const NOW = updateChange().now as NonNullable<ReturnType<typeof updateChange>['now']>;

describe('the buttons (requirement 11)', () => {
  const buttons = (over: Parameters<typeof card>[0]) => {
    const v = view(over);
    return [v.canConfirm, v.canDismiss, v.canLookAgain];
  };

  it('Confirm and Dismiss while a confirmation would apply', () => {
    expect(buttons({})).toEqual([true, true, false]);
    expect(buttons({ change: updateChange() })).toEqual([true, true, false]);
  });

  it('no Confirm when the card says it would be refused, whatever `stale` says', () => {
    for (const change of [createChange(), updateChange()]) {
      expect(buttons({ change, wouldRefuse: 'currency_mismatch', stale: false })).toEqual([
        false,
        true,
        true,
      ]);
    }
    // `stale` alone is not what decides.
    expect(buttons({ stale: true })).toEqual([true, true, false]);
  });

  it('no Confirm where nothing would be stored or what it is about is not there', () => {
    for (const change of [
      null,
      createChange({ wouldStore: null }),
      createChange({ listing: null }),
      updateChange({ wouldStore: null }),
      updateChange({ now: null }),
      updateChange({ now: { ...NOW, status: 'archived' } }),
    ]) {
      expect(buttons({ change })).toEqual([false, true, true]);
    }
  });

  it('none once it is not pending; one being made can be looked at again', () => {
    for (const state of CHAT_PROPOSAL_STATES) {
      if (state === 'pending') continue;
      expect(buttons({ state })).toEqual([false, false, state === 'applying']);
    }
  });
});

describe('what the card says', () => {
  it('its sentence is the server’s, its `change` read only while pending', () => {
    const done = view({
      state: 'applied',
      message: 'The watch was added.',
      applied: { watchId: 4, created: true, targetPriceStored: true },
    });
    expect(done).toEqual({
      kind: null,
      message: 'The watch was added.',
      until: null,
      watchName: null,
      listings: [],
      facts: [],
      notes: [],
      watchId: 4,
      canConfirm: false,
      canDismiss: false,
      canLookAgain: false,
    });
  });

  it('a new watch: its listing and what would be stored', () => {
    const v = view({
      change: createChange({ listing: cardListing({ variant: 'Red', gone: true }) }),
    });
    expect(v.kind).toBe(c.cardKind.create_watch);
    expect(v.until).toBe(c.confirmUntil(ELEVEN));
    expect(v.listings).toEqual([
      {
        listingId: 57,
        title: 'Widget Pro',
        host: 'shop.example',
        variant: 'Red',
        currency: 'priced in CAD',
        gone: true,
      },
    ]);
    expect(v.facts.map((f) => f.value)).toEqual(['CA$800.00', 'no', 'no', 'yes']);
    expect(v.notes).toEqual([]);
  });

  it('a listing already watched: confirming changes nothing, and a target is not taken', () => {
    const watchThere = { watchId: 4, status: 'active', tracksListing: true } as const;
    const kept = view({
      change: createChange({ watchThere, wouldStore: { ...HELD, targetPrice: cad(70_000) } }),
    });
    expect(kept.notes).toEqual([c.changesNothing, c.targetNotTaken('CA$800.00')]);
    expect(kept.facts[0]?.value).toBe('CA$700.00');
    expect([kept.watchId, kept.canConfirm]).toEqual([4, true]);
    const same = view({
      change: createChange({ watchThere, wouldStore: { ...HELD, targetPrice: cad(80_000) } }),
    });
    expect(same.notes).toEqual([c.changesNothing]);
  });

  it('a listing followed by another watch: confirming makes a second one', () => {
    expect(view({ change: createChange({ followedBy: [4, 6] }) }).notes).toEqual([
      c.secondWatch('4, 6'),
    ]);
  });

  it('an update: each thing now and after, and what stays', () => {
    const v = view({
      change: updateChange({
        now: { ...NOW, targetPrice: cad(90_000), name: 'a widget' },
        wouldStore: { ...HELD, paused: true, targetPrice: cad(70_000) },
      }),
    });
    expect(v.watchName).toBe('a widget');
    expect(v.facts).toEqual([
      { name: c.fact.target, value: 'CA$900.00 now, CA$700.00 once confirmed' },
      { name: c.fact.drop, value: 'of at least 5% (stays)' },
      { name: c.fact.restock, value: 'no (stays)' },
      { name: c.fact.checked, value: 'yes now, no, paused once confirmed' },
    ]);
  });

  it('an update that cannot be confirmed shows only what was suggested', () => {
    const facts = (suggested: ReturnType<typeof updateChange>['suggested']) =>
      view({ wouldRefuse: 'archived', change: updateChange({ wouldStore: null, suggested }) })
        .facts;
    expect(facts({ paused: null, targetPrice: { change: 'set', price: cad(70_000) } })).toEqual([
      { name: c.fact.target, value: 'CA$700.00' },
    ]);
    expect(facts({ paused: false, targetPrice: { change: 'clear' } })).toEqual([
      { name: c.fact.target, value: c.noTarget },
      { name: c.fact.checked, value: c.active },
    ]);
    expect(facts({ paused: null, targetPrice: { change: 'keep' } })).toEqual([]);
  });

  it('a currency that is not known is said, not guessed', () => {
    const listing = cardListing({ currency: 'unknown', title: null });
    expect(view({ change: createChange({ listing }) }).listings[0]).toMatchObject({
      currency: c.currencyNotKnown,
      title: null,
    });
  });
});
