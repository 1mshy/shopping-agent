import { CHAT_PROPOSAL_STATES } from '@agentic-dasher/shared';
import { describe, expect, it } from 'vitest';
import { t } from '../strings.ts';
import { cardMessage, cardView } from './card.ts';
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

describe('every combination of what a card can hold', () => {
  /** The facts that ask the person to check the target, with what they stand beside. */
  const asks = (v: ReturnType<typeof view>) =>
    v.facts.filter((f) => f.check !== undefined).map((f) => [f.name, f.check]);
  const CHECK = [[c.fact.target, c.checkTarget]];
  const said = (v: ReturnType<typeof view>) =>
    [v.until ?? '', ...v.notes, ...v.facts.flatMap((f) => [f.name, f.value])].join('\n');
  const refusals = [null, 'listing_not_watchable'];
  const stores = [null, HELD, { ...HELD, targetPrice: cad(80_000) }];

  it('a new watch: what confirming would do is said only where it can be confirmed', () => {
    let seen = 0;
    let asked = 0;
    for (const wouldRefuse of refusals)
      for (const wouldStore of stores)
        for (const targetPrice of [null, cad(80_000)])
          for (const listing of [null, cardListing()])
            for (const tracksListing of [null, true, false])
              for (const followedBy of [[], [4], [4, 6]]) {
                seen += 1;
                const watchThere =
                  tracksListing === null
                    ? null
                    : ({ watchId: 9, status: 'active', tracksListing } as const);
                const change = createChange({
                  wouldStore,
                  targetPrice,
                  listing,
                  watchThere,
                  followedBy,
                });
                const v = view({ wouldRefuse, change });
                const has = (note: string) => v.notes.includes(note);
                expect(v.canConfirm).toBe(
                  wouldRefuse === null && wouldStore !== null && listing !== null,
                );
                if (!v.canConfirm) {
                  expect(said(v)).not.toMatch(/confirm|will not be stored/i);
                  // What was suggested is not told as what the watch holds.
                  expect(v.facts.map((f) => f.name)).toEqual([c.fact.suggestedTarget]);
                }
                const alone = watchThere === null && followedBy.length > 0;
                expect(has(c.alreadyFollowed)).toBe(alone);
                expect(has(c.oneMoreWatch)).toBe(v.canConfirm && alone);
                expect(has(c.changesNothing)).toBe(v.canConfirm && watchThere !== null);
                expect(has(c.targetNotTaken('CA$800.00'))).toBe(
                  v.canConfirm &&
                    watchThere !== null &&
                    targetPrice !== null &&
                    wouldStore?.targetPrice == null,
                );
                expect(has(c.listingNotYours)).toBe(listing === null);
                // Only a target confirming would store: not one a watch already there keeps out.
                const stored = targetPrice !== null && wouldStore?.targetPrice != null;
                const newly = v.canConfirm && watchThere === null && stored;
                expect(asks(v)).toEqual(newly ? CHECK : []);
                if (newly) asked += 1;
              }
    expect([seen, asked]).toEqual([216, 3]);
  });

  it('a change of a watch: the same', () => {
    let seen = 0;
    let asked = 0;
    const targets = [
      { change: 'keep' },
      { change: 'clear' },
      { change: 'set', price: cad(80_000) },
    ] as const;
    const nows = [
      null,
      NOW,
      { ...NOW, status: 'archived' as const },
      { ...NOW, listings: [], targetPrice: cad(80_000) },
    ];
    for (const wouldRefuse of refusals)
      for (const wouldStore of stores)
        for (const paused of [null, true, false])
          for (const targetPrice of targets)
            for (const now of nows) {
              seen += 1;
              const suggested = { paused, targetPrice };
              const v = view({ wouldRefuse, change: updateChange({ wouldStore, suggested, now }) });
              expect(v.canConfirm).toBe(
                wouldRefuse === null &&
                  wouldStore !== null &&
                  now !== null &&
                  now.status !== 'archived',
              );
              expect(v.notes).toEqual(now?.listings.length === 0 ? [c.noListings] : []);
              if (v.canConfirm) {
                expect(v.facts).toHaveLength(4);
              } else {
                expect(said(v)).not.toMatch(/confirm|stays/i);
                expect(v.facts.map((f) => f.name)).toEqual([
                  ...(targetPrice.change === 'keep' ? [] : [c.fact.suggestedTarget]),
                  ...(paused === null ? [] : [c.fact.suggestedChecked]),
                ]);
              }
              // Set to what the watch does not hold yet: one that stays, or goes, is not asked about.
              const newly =
                v.canConfirm &&
                targetPrice.change === 'set' &&
                wouldStore?.targetPrice != null &&
                now?.targetPrice === null;
              expect(asks(v)).toEqual(newly ? CHECK : []);
              if (newly) asked += 1;
            }
    expect([seen, asked]).toEqual([216, 3]);
  });

  it('never asks for a confirmation that is not offered', () => {
    const asks = card({ change: createChange({ wouldStore: null }) });
    expect(cardMessage(asks)).toBe(c.cannotConfirmHere);
    expect(cardMessage(card({ wouldRefuse: 'archived', message: 'Why.' }))).toBe('Why.');
  });
});

describe('what the card says', () => {
  it('its sentence is the server’s, its `change` read only while pending', () => {
    expect(cardMessage(card())).toBe(card().message);
    expect(cardMessage(card({ state: 'applied', change: null }))).toBe(card().message);
    const done = view({
      state: 'applied',
      message: 'The watch was added.',
      applied: { watchId: 4, created: true, targetPriceStored: true },
    });
    expect(done).toEqual({
      kind: null,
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
    expect(v.until).toBe(c.expires(ELEVEN));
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
    const v = view({ change: createChange({ followedBy: [4, 6] }) });
    expect(v.notes).toEqual([c.alreadyFollowed, c.oneMoreWatch]);
    expect(v.watchId).toBe(4);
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
      { name: c.fact.checked, value: 'yes now, paused once confirmed' },
    ]);
  });

  it('an update that cannot be confirmed shows only what was suggested', () => {
    const facts = (suggested: ReturnType<typeof updateChange>['suggested']) =>
      view({ wouldRefuse: 'archived', change: updateChange({ wouldStore: null, suggested }) })
        .facts;
    expect(facts({ paused: null, targetPrice: { change: 'set', price: cad(70_000) } })).toEqual([
      { name: c.fact.suggestedTarget, value: 'CA$700.00' },
    ]);
    expect(facts({ paused: false, targetPrice: { change: 'clear' } })).toEqual([
      { name: c.fact.suggestedTarget, value: c.noTarget },
      { name: c.fact.suggestedChecked, value: c.active },
    ]);
    expect(facts({ paused: null, targetPrice: { change: 'keep' } })).toEqual([]);
  });

  it('a target changed from one amount to another is asked about; the same one is not', () => {
    const check = (now: number, price: number) =>
      view({
        change: updateChange({
          suggested: { paused: null, targetPrice: { change: 'set', price: cad(price) } },
          now: { ...NOW, targetPrice: cad(now) },
          wouldStore: { ...HELD, targetPrice: cad(price) },
        }),
      }).facts[0];
    expect(check(90_000, 70_000)).toEqual({
      name: c.fact.target,
      value: 'CA$900.00 now, CA$700.00 once confirmed',
      check: c.checkTarget,
    });
    expect(check(70_000, 70_000)).toEqual({ name: c.fact.target, value: 'CA$700.00 (stays)' });
  });

  it('a currency that is not known is said, not guessed', () => {
    const listing = cardListing({ currency: 'unknown', title: null });
    expect(view({ change: createChange({ listing }) }).listings[0]).toMatchObject({
      currency: c.currencyNotKnown,
      title: null,
    });
  });
});
