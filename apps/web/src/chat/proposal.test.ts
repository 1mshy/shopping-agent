import type { ChatProposalCard } from '@agentic-dasher/shared';
import { beforeEach, describe, expect, it } from 'vitest';
import { t } from '../strings.ts';
import { asking, askingUpdate, card, doorAnswer, FakeServer, refusal } from './fixtures.ts';
import { canDecide, ProposalController, sentenceOf, storedOf } from './proposal.ts';

const c = t.chat;
const READ = 'GET /chat/proposals/8';
const CONFIRM = 'POST /chat/proposals/8/confirm';
const DISMISS = 'POST /chat/proposals/8/dismiss';

let server: FakeServer;
let door: ProposalController;
const state = () => door.state();
const both = () => [canDecide(state(), 'confirm'), canDecide(state(), 'dismiss')];
const done = (over: Partial<ChatProposalCard> = {}) =>
  card({ state: 'applied', message: 'The watch was added.', ...over });

beforeEach(async () => {
  server = new FakeServer();
  door = new ProposalController(8, server.deps);
  door.open();
  await server.last().answer(card());
});

describe('a confirmation (requirement 12)', () => {
  it('stays open as long as it takes, pressed once, and says that it is being done', async () => {
    void door.decide('confirm');
    expect([server.last().line, server.last().body]).toEqual([CONFIRM, {}]);
    expect([sentenceOf(state()), both()]).toEqual([c.confirming, [false, false]]);
    // Two minutes later nothing has given up, and pressing again sends nothing.
    server.nowMs += 120_000;
    void door.decide('confirm');
    void door.decide('dismiss');
    expect(server.lines()).toEqual([READ, CONFIRM]);
    expect(state().acting).toBe('confirm');
  });

  it('answers with the door’s sentence, then reads the card again', async () => {
    void door.decide('confirm');
    await server.last().answer(doorAnswer());
    expect([sentenceOf(state()), both()]).toEqual(['The watch was added.', [false, false]]);
    expect(server.last().line).toBe(READ);
    await server.last().answer(done({ message: 'As read again.' }));
    expect(sentenceOf(state())).toBe('As read again.');
  });

  it('an unknown outcome is said, and the card may go on to say more', async () => {
    const maybe = 'This may have been made. Check your watches.';
    void door.decide('confirm');
    await server
      .last()
      .answer(doorAnswer({ result: 'outcome_unknown', message: maybe, applied: null }));
    expect(sentenceOf(state())).toBe(maybe);
    await server.last().answer(card({ state: 'applying', message: maybe }));
    expect([sentenceOf(state()), both()]).toEqual([maybe, [false, false]]);
    void door.look();
    await server.last().answer(done());
    expect(sentenceOf(state())).toBe('The watch was added.');
  });

  it('a busy server did nothing: said, and it can be pressed again', async () => {
    void door.decide('confirm');
    await server.last().refuse(refusal(503, 'busy'));
    expect([state().actError, both()]).toEqual([c.nothingDone, [true, true]]);
    expect(server.lines()).toEqual([READ, CONFIRM]);
    void door.decide('confirm');
    expect([server.last().line, state().actError]).toEqual([CONFIRM, null]);
  });

  it('a refusal did nothing: said as such, with the buttons back and no read', async () => {
    void door.decide('confirm');
    await server.last().refuse(refusal(429, 'http_429'));
    expect([state().actError, both()]).toEqual([c.refusedNothingDone, [true, true]]);
    expect(server.last().line).toBe(CONFIRM);
  });

  it('one that says the answer does not fit the card reads the card again, and stays said', async () => {
    void door.decide('confirm');
    await server.last().refuse(refusal(400, 'invalid'));
    expect([server.last().line, state().actError]).toEqual([READ, c.refusedNothingDone]);
    await server.last().answer(card({ change: asking() }));
    // It asks now what it did not ask before.
    expect([state().actError, both()]).toEqual([c.refusedNothingDone, [false, true]]);
    door.typeTarget('850');
    void door.decide('confirm');
    expect(state().actError).toBeNull();
  });

  it('a card that is no card is said, and can be looked at again', async () => {
    void door.look();
    await server.last().answer(null);
    expect([state().loadError?.text, state().loading]).toEqual([c.errorUnread, false]);
  });

  it('a lost answer is not known: no button and no old sentence until the card was read', async () => {
    for (const [error, text] of [
      [refusal(0, 'network'), c.answerLost],
      [refusal(500, 'http_500'), c.answerFailed],
      [refusal(503, 'http_503'), c.answerFailed],
      [new TypeError('not what this app reads'), c.answerUnread],
    ] as const) {
      void door.decide('confirm');
      await server.last().refuse(error);
      expect([state().actError, sentenceOf(state()), both()]).toEqual([text, null, [false, false]]);
      // The read fails too: still nothing is offered but to look again.
      await server.last().refuse(refusal(0, 'network'));
      expect([state().loadError?.text, both()]).toEqual([c.error.network, [false, false]]);
      void door.look();
      await server.last().answer(card());
      expect(both()).toEqual([true, true]);
      // Not beside "nothing has changed yet": what is known now is what was read since.
      expect(state().actError).toBe(c.readAfterLost);
    }
  });

  it('what became of a lost one is on the card, which then stands alone', async () => {
    void door.decide('confirm');
    await server.last().refuse(refusal(0, 'network'));
    await server.last().answer(done());
    expect([state().actError, sentenceOf(state())]).toEqual([null, 'The watch was added.']);
  });

  it('a card read before the answer does not come after it', async () => {
    void door.look();
    const early = server.last();
    void door.decide('confirm');
    await server.last().answer(doorAnswer());
    await early.answer(card());
    expect(both()).toEqual([false, false]);
    expect(sentenceOf(state())).toBe('The watch was added.');
  });

  it('is not sent for a card that says it would be refused', async () => {
    void door.look();
    await server.last().answer(card({ wouldRefuse: 'watch_lookup_pending' }));
    void door.decide('confirm');
    expect(server.lines()).toEqual([READ, READ]);
    expect(both()).toEqual([false, true]);
  });
});

describe('a target price that is asked for', () => {
  const cad = (amountMinor: number) => ({ amountMinor, currency: 'CAD' });
  const read = async (change: ChatProposalCard['change']) => {
    void door.look();
    await server.last().answer(card({ change }));
  };
  beforeEach(() => read(asking()));

  it('is not confirmed while nothing is chosen, or what is typed cannot be read', () => {
    const cannot = () => {
      void door.decide('confirm');
      expect([both(), server.last().line]).toEqual([[false, true], READ]);
    };
    cannot();
    door.pickTarget('amount');
    cannot();
    for (const text of ['0', '1,250.00', '$850']) {
      door.typeTarget(text);
      cannot();
    }
  });

  it('is sent as typed, in minor units of the currency asked in', () => {
    door.typeTarget('849,50');
    void door.decide('confirm');
    expect([server.last().line, server.last().body]).toEqual([
      CONFIRM,
      { targetPrice: cad(84_950) },
    ]);
  });

  it('is sent in the minor units the server means where a browser counts no decimals', async () => {
    for (const [currency, amountMinor, shown] of [
      ['HUF', 125_000, 'HUF\u00a01,250.00'],
      ['IQD', 1_250_000, 'IQD\u00a01,250.000'],
    ] as const) {
      const price = { amountMinor, currency };
      await read(asking(currency));
      door.typeTarget('1250');
      void door.decide('confirm');
      expect(server.last().body).toEqual({ targetPrice: price });
      const applied = { watchId: 4, created: true, targetPriceStored: true, target: { price } };
      await server.last().answer(doorAnswer({ applied }));
      expect(storedOf(state())).toBe(c.heldTarget(shown));
    }
  });

  it('is sent as null for the other choice, whatever was typed before it', () => {
    door.typeTarget('850');
    door.pickTarget('none');
    expect(state()).toMatchObject({ pick: 'none', text: '850' });
    void door.decide('confirm');
    expect(server.last().body).toEqual({ targetPrice: null });
  });

  it('is no part of a dismissal', () => {
    door.typeTarget('850');
    void door.decide('dismiss');
    expect([server.last().line, server.last().body]).toEqual([DISMISS, {}]);
  });

  it('cannot be changed while a confirmation of it is open', () => {
    door.typeTarget('850');
    void door.decide('confirm');
    door.typeTarget('900');
    door.pickTarget('none');
    expect(state()).toMatchObject({ pick: 'amount', text: '850' });
  });

  it('is kept over a read that asks the same, and dropped where the card asks otherwise', async () => {
    door.typeTarget('850');
    await read(asking());
    expect(state()).toMatchObject({ pick: 'amount', text: '850' });
    // The same digits would be another amount.
    await read(asking('JPY'));
    expect(state()).toMatchObject({ pick: null, text: '' });
    door.typeTarget('850');
    await read(asking());
    door.pickTarget('none');
    // "No target price" is not "keep the present one".
    await read(askingUpdate());
    expect(state()).toMatchObject({ pick: null, text: '' });
    door.pickTarget('none');
    await read(askingUpdate(70_000));
    expect(state()).toMatchObject({ pick: null, text: '' });
  });

  it('says what was stored from the answer on, once', async () => {
    door.typeTarget('850');
    void door.decide('confirm');
    expect(storedOf(state())).toBeNull();
    const applied = {
      watchId: 4,
      created: true,
      targetPriceStored: true,
      target: { price: { amountMinor: 85_000, currency: 'CAD' as const } },
    };
    await server.last().answer(doorAnswer({ applied }));
    expect(storedOf(state())).toBe(c.heldTarget('CA$850.00'));
    await server.last().answer(done({ applied, change: null }));
    expect(storedOf(state())).toBe(c.heldTarget('CA$850.00'));
  });
});

describe('the rest of the card', () => {
  it('a dismissal is sent to its own door', async () => {
    void door.decide('dismiss');
    expect([server.last().line, sentenceOf(state())]).toEqual([DISMISS, c.dismissing]);
  });

  it('a suggestion that is not there any more says so and offers nothing', async () => {
    void door.decide('confirm');
    await server.last().refuse(refusal(404, 'not_found'));
    expect([sentenceOf(state()), both()]).toEqual([c.cardGone, [false, false]]);
    door.open();
    expect(server.lines()).toEqual([READ, CONFIRM]);
  });

  it('two cards for one listing stand alone', async () => {
    const other = new ProposalController(9, server.deps);
    other.open();
    await server.last().answer(card({ id: 9 }));
    void door.decide('confirm');
    expect(canDecide(other.state(), 'confirm')).toBe(true);
  });
});
