import { CHAT_PROPOSAL_STATES } from '@agentic-dasher/shared';
import { describe, expect, it } from 'vitest';
import { t } from '../strings.ts';
import {
  cardMessage,
  cardView,
  chosenTarget,
  confirmBody,
  storedTarget,
  type TargetInput,
} from './card.ts';
import {
  asGiven,
  asking,
  askingUpdate,
  card,
  cardListing,
  createChange,
  ELEVEN,
  HELD,
  updateChange,
} from './fixtures.ts';

const c = t.chat;
const view = (over: Parameters<typeof card>[0] = {}, input?: TargetInput) =>
  cardView(card(over), asGiven, input);
const typed = (text: string): TargetInput => ({ pick: 'amount', text });
const NONE: TargetInput = { pick: 'none', text: '' };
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
  const said = (v: ReturnType<typeof view>) =>
    [v.until ?? '', ...v.notes, ...v.facts.flatMap((f) => [f.name, f.value])].join('\n');
  const refusals = [null, 'listing_not_watchable'];
  const stores = [null, HELD, { ...HELD, targetPrice: cad(80_000) }];

  it('a new watch: what confirming would do is said only where it can be confirmed', () => {
    let seen = 0;
    for (const wouldRefuse of refusals)
      for (const wouldStore of stores)
        for (const targetPrice of ['none', 'ask'] as const)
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
                  expect(v.facts).toEqual([
                    {
                      name: c.fact.suggestedTarget,
                      value: targetPrice === 'ask' ? c.targetToType : c.noTarget,
                    },
                  ]);
                }
                const alone = watchThere === null && followedBy.length > 0;
                expect(has(c.alreadyFollowed)).toBe(alone);
                expect(has(c.oneMoreWatch)).toBe(v.canConfirm && alone);
                expect(has(c.changesNothing)).toBe(v.canConfirm && watchThere !== null);
                expect(has(c.targetNotAsked)).toBe(
                  v.canConfirm && watchThere !== null && targetPrice === 'ask',
                );
                expect(has(c.listingNotYours)).toBe(listing === null);
              }
    expect(seen).toBe(216);
  });

  it('a change of a watch: the same', () => {
    let seen = 0;
    const targets = ['keep', 'clear', 'ask'] as const;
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
                  ...(targetPrice === 'keep' ? [] : [c.fact.suggestedTarget]),
                  ...(paused === null ? [] : [c.fact.suggestedChecked]),
                ]);
              }
            }
    expect(seen).toBe(216);
  });

  it('never asks for a confirmation that is not offered', () => {
    const vain = card({ change: createChange({ wouldStore: null }) });
    expect(cardMessage(vain)).toBe(c.cannotConfirmHere);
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
      applied: { watchId: 4, created: true, targetPriceStored: null, target: null },
    });
    expect(done).toEqual({
      kind: null,
      until: null,
      watchName: null,
      listings: [],
      facts: [],
      notes: [],
      watchId: 4,
      ask: null,
      confirm: c.confirm,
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
    expect(v.facts.map((f) => f.value)).toEqual(['none', 'of at least 5%', 'no', 'yes']);
    expect(v.notes).toEqual([]);
  });

  it('a listing already watched: confirming changes nothing, and no target is asked for', () => {
    const watchThere = { watchId: 4, status: 'active', tracksListing: true } as const;
    const kept = view({
      change: createChange({
        targetPrice: 'ask',
        watchThere,
        wouldStore: { ...HELD, targetPrice: cad(70_000) },
      }),
    });
    expect(kept.notes).toEqual([c.changesNothing, c.targetNotAsked]);
    expect([kept.ask, kept.confirm]).toEqual([null, c.confirm]);
    expect(kept.facts[0]?.value).toBe('CA$700.00');
    expect([kept.watchId, kept.canConfirm]).toEqual([4, true]);
    expect(view({ change: createChange({ watchThere }) }).notes).toEqual([c.changesNothing]);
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
    expect(facts({ paused: null, targetPrice: 'ask' })).toEqual([
      { name: c.fact.suggestedTarget, value: c.targetToType },
    ]);
    expect(facts({ paused: false, targetPrice: 'clear' })).toEqual([
      { name: c.fact.suggestedTarget, value: c.noTarget },
      { name: c.fact.suggestedChecked, value: c.active },
    ]);
    expect(facts({ paused: null, targetPrice: 'keep' })).toEqual([]);
  });

  it('a currency that is not known is said, not guessed', () => {
    const listing = cardListing({ currency: 'unknown', title: null });
    expect(view({ change: createChange({ listing }) }).listings[0]).toMatchObject({
      currency: c.currencyNotKnown,
      title: null,
    });
  });

  it('once done, what target price the watch then held, and nothing where that is not recorded', () => {
    const applied = { watchId: 4, created: true, targetPriceStored: true };
    expect(storedTarget({ ...applied, target: { price: cad(85_000) } })).toBe(
      c.heldTarget('CA$850.00'),
    );
    expect(storedTarget({ ...applied, target: { price: null } })).toBe(c.heldNoTarget);
    expect(storedTarget({ ...applied, target: null })).toBeNull();
    expect(storedTarget(null)).toBeNull();
  });
});

describe('a target price that is asked for', () => {
  const values = (v: ReturnType<typeof view>) => v.facts.map((f) => f.value);

  it('is empty at first: no amount of anyone’s, and nothing said of what is not chosen', () => {
    const v = view({ change: asking() });
    expect(v.ask).toEqual({
      field: 'Target price (CAD)',
      form: c.targetForm(2, '1250 or 1249.99'),
      other: c.targetNone,
      pick: null,
      text: '',
      error: null,
    });
    expect(values(v)).toEqual([c.targetNotChosen, c.dependsOnTarget, 'no', 'yes']);
    expect([v.canConfirm, v.confirm]).toEqual([true, c.confirm]);
    expect(JSON.stringify(v)).not.toContain('CA$');
  });

  it('says of each choice what confirming then stores, and the button repeats the amount', () => {
    const amount = view({ change: asking() }, typed('850'));
    expect(values(amount)).toEqual(['CA$850.00', c.noDrop, 'no', 'yes']);
    expect(amount.confirm).toBe('Confirm with CA$850.00');
    const none = view({ change: asking() }, NONE);
    expect(values(none)).toEqual([c.noTarget, 'of at least 5%', 'no', 'yes']);
    expect(none.confirm).toBe(c.confirmWithNone);
  });

  it('on a watch, the other choice keeps the present one, or none', () => {
    const open = view({ change: askingUpdate() });
    expect(open.ask?.other).toBe('Keep the present target price, CA$900.00');
    expect(values(open)[0]).toBe('CA$900.00 now, what follows is not chosen yet');
    const kept = view({ change: askingUpdate() }, NONE);
    expect([values(kept)[0], kept.confirm]).toEqual([
      'CA$900.00 (stays)',
      'Confirm, keeping CA$900.00',
    ]);
    const set = view({ change: askingUpdate() }, typed('700'));
    expect([values(set)[0], set.confirm]).toEqual([
      'CA$900.00 now, CA$700.00 once confirmed',
      'Confirm with CA$700.00',
    ]);
    expect(values(view({ change: askingUpdate() }, typed('900')))[0]).toBe('CA$900.00 (stays)');
    // One without a target has the default drop rule, and keeps it beside a target.
    const bare = askingUpdate(null);
    expect(view({ change: bare }).ask?.other).toBe(c.targetKeepNone);
    expect(values(view({ change: bare })).slice(0, 2)).toEqual([
      c.changeNotChosen('none'),
      'of at least 5% (stays)',
    ]);
    expect(values(view({ change: bare }, typed('700'))).slice(0, 2)).toEqual([
      'none now, CA$700.00 once confirmed',
      'of at least 5% (stays)',
    ]);
    const left = view({ change: bare }, NONE);
    expect([values(left)[1], left.confirm]).toEqual(['of at least 5% (stays)', c.confirmWithNone]);
  });

  it('a pause in the same suggestion is said whatever is chosen', () => {
    const base = askingUpdate();
    const change = {
      ...base,
      suggested: { paused: true, targetPrice: 'ask' as const },
      wouldStore: { ...HELD, targetPrice: cad(90_000), dropBasisPoints: null, paused: true },
      asks: {
        currency: 'CAD' as const,
        holds: { paused: true, dropBasisPoints: null, restock: false },
      },
    };
    for (const input of [undefined, NONE, typed('700'), typed('x')]) {
      expect(values(view({ change }, input))[3]).toBe('yes now, paused once confirmed');
    }
  });

  it('takes an amount only in the form shown beside the field, and never guesses', () => {
    const read = (text: string, currency?: 'JPY' | 'KWD') =>
      chosenTarget(card({ change: asking(currency) }), typed(text));
    for (const [text, minor] of [
      ['850', 85_000],
      [' 850 ', 85_000],
      ['1249.99', 124_999],
      ['1249,99', 124_999],
      ['0.01', 1],
    ] as const) {
      expect(read(text)).toEqual(cad(minor));
    }
    const grouped = ['1,250.00', '1 250', '1.250', '1,250'];
    const marked = ['$850', '850 CAD', '1e3', '-5', '+5', '٨٥٠'];
    for (const text of ['', ' ', '0', '0.00', '99999999999999999', ...grouped, ...marked]) {
      expect([text, read(text)]).toEqual([text, undefined]);
      const { ask, confirm } = view({ change: asking() }, typed(text));
      const said = text.trim() === '' ? null : c.targetUnread('CAD', '1250 or 1249.99');
      expect([text, ask?.error, ask?.text, confirm]).toEqual([text, said, text, c.confirm]);
    }
    expect(read('850.5', 'JPY')).toBeUndefined();
    expect(read('850', 'JPY')).toEqual({ amountMinor: 850, currency: 'JPY' });
    expect(view({ change: asking('JPY') }).ask?.form).toBe(c.targetForm(0, '1250'));
    // Three decimals: one point is a decimal point there, and the button says how it was read.
    expect(read('1.250', 'KWD')).toEqual({ amountMinor: 1250, currency: 'KWD' });
    const kwd = view({ change: asking('KWD') }, typed('1.250'));
    expect([kwd.confirm, kwd.ask?.form]).toEqual([
      'Confirm with KWD\u00a01.250',
      c.targetForm(3, '1250 or 1249.999'),
    ]);
  });

  it('is in the server’s minor units where a browser counts no decimals, and said as it is meant', () => {
    for (const [currency, amountMinor, shown, form] of [
      ['HUF', 125_000, 'HUF\u00a01,250.00', c.targetForm(2, '1250 or 1249.99')],
      ['IQD', 1_250_000, 'IQD\u00a01,250.000', c.targetForm(3, '1250 or 1249.999')],
    ] as const) {
      const asks = card({ change: asking(currency) });
      const targetPrice = { amountMinor, currency };
      expect(confirmBody(asks, typed('1250'))).toEqual({ targetPrice });
      const v = cardView(asks, asGiven, typed('1250'));
      expect([v.confirm, v.facts[0]?.value, v.ask?.form]).toEqual([
        `Confirm with ${shown}`,
        shown,
        form,
      ]);
      const applied = { watchId: 4, created: true, targetPriceStored: true };
      expect(storedTarget({ ...applied, target: { price: targetPrice } })).toBe(
        c.heldTarget(shown),
      );
    }
    expect(confirmBody(card({ change: asking('HUF') }), typed('1249.99'))).toEqual({
      targetPrice: { amountMinor: 124_999, currency: 'HUF' },
    });
  });

  it('is asked only where confirming would apply', () => {
    for (const over of [
      { wouldRefuse: 'no_currency_yet' },
      { state: 'applied' },
      { change: { ...asking(), listing: null } },
    ] as const) {
      const v = view({ change: asking(), ...over }, typed('850'));
      expect([v.ask, v.confirm]).toEqual([null, c.confirm]);
      expect(chosenTarget(card({ change: asking(), ...over }), typed('850'))).toBeUndefined();
    }
    expect(chosenTarget(card(), NONE)).toBeUndefined();
  });
});
