// What a sitting does with every way a save can end. The server is stood in for by hand: `store` is
// what it keeps, and a test says what becomes of each request.
import type { ReviewSheet, SaveReviewAnswer } from '@agentic-dasher/shared';
import { describe, expect, it } from 'vitest';
import { refusal } from '../chat/fixtures.ts';
import { ApiFailure } from '../http.ts';
import {
  type Behind,
  FILE,
  fakeDeps,
  listing,
  pair,
  price,
  Queue,
  READ_AT,
  read,
} from './fixtures.ts';
import { SittingController } from './sitting.ts';
import { w } from './words.ts';

const GET = `GET /review/files/${FILE}`;
const PUT = `PUT /review/files/${FILE}/labels`;
const lost = () => new ApiFailure(0, 'network', 'The server cannot be reached.', undefined, null);

async function open(pairs = [pair('p1')], behind: Behind = {}) {
  const queue = new Queue(pairs, behind);
  const fake = fakeDeps();
  const sitting = new SittingController(FILE, fake.deps);
  sitting.open();
  await fake.server.last().answer(queue.sheet());
  const { server } = fake;
  const sent = () => server.last().body as SaveReviewAnswer;
  return {
    ...fake,
    queue,
    sitting,
    state: sitting.state,
    at: () => {
      const { at } = sitting.state();
      return at === null ? null : `${at.question} ${at.id}`;
    },
    sent,
    puts: () => server.calls.filter((c) => c.line === PUT).map((c) => c.body as SaveReviewAnswer),
    /** The server stores what was sent last and says so. */
    stored: () => server.last().answer(queue.store(sent())),
  };
}
type Sitting = Awaited<ReturnType<typeof open>>;
/** Gives an answer that is stored. */
const give = async (s: Sitting, value: SaveReviewAnswer['value']) => {
  void s.sitting.answer(value);
  await s.stored();
};
const conflict = (s: Sitting, id: string) =>
  new ApiFailure(409, 'conflict', 'Another answer.', undefined, null, null, {
    error: { code: 'conflict', message: 'Another answer.' },
    saved: s.queue.saved(id),
  });

describe('opening', () => {
  it('opens at the first question without an answer', async () => {
    const answered = listing('a', { relation: 'exact', prices: [price('a1', { answer: 'yes' })] });
    const s = await open([pair('p1', { listings: [answered, listing('b')] })]);
    expect(s.server.lines()).toEqual([GET]);
    expect(s.at()).toBe('relation b');
  });

  it('is at the end when every question has one', async () => {
    const s = await open([pair('p1', { listings: [], bestOffer: { found: false } })]);
    expect([s.at(), s.state().sheet?.id]).toEqual([null, FILE]);
  });

  it('says what went wrong, and reads again when asked to', async () => {
    const { server, deps } = fakeDeps();
    const sitting = new SittingController(FILE, deps);
    sitting.open();
    await server.last().refuse(refusal(500, 'damaged'));
    expect(sitting.state()).toMatchObject({ loadError: 'damaged', loading: false, sheet: null });
    void sitting.load();
    await server.last().answer({ something: 'else' });
    expect(sitting.state().loadError).toBe(w.unread);
    void sitting.load();
    await server.last().refuse(refusal(404, 'not_found'));
    expect(sitting.state().loadError).toBe(w.notFound);
    // Not found once is no proof that it is gone.
    void sitting.load();
    await server.last().answer(new Queue([pair('p1')]).sheet());
    expect(sitting.state()).toMatchObject({ loadError: null, at: { id: 'p1-a' } });
  });
});

describe('an answer', () => {
  it('goes on only when the server has it, and sends what was on the screen before it', async () => {
    const s = await open([pair('p1')], { prices: { 'p1-a': ['o1'] } });
    void s.sitting.answer('exact');
    expect(s.sent()).toEqual({ question: 'relation', id: 'p1-a', value: 'exact', was: null });
    expect([s.at(), s.state().saving]).toEqual(['relation p1-a', true]);
    await s.stored();
    expect([s.at(), s.state().saving, s.state().said?.text]).toEqual(['price o1', false, w.saved]);
    await give(s, 'yes');
    expect(s.at()).toBe('relation p1-b');
    expect(s.state().sheet?.progress.prices).toEqual({ answered: 1, left: 0, shown: 1 });
  });

  it('does the same, at the same moment, for a listing with no price question', async () => {
    const seen = async (behind: Behind) => {
      const s = await open([pair('p1')], behind);
      const states: unknown[] = [];
      s.sitting.subscribe(() => {
        const { sheet: _, at: __, ...rest } = s.state();
        states.push(rest);
      });
      await give(s, 'exact');
      return { states, requests: s.server.lines(), clock: s.clock.nowMs };
    };
    expect(await seen({})).toEqual(await seen({ prices: { 'p1-a': ['o1'] } }));
  });

  it('takes one at a time, and none in the first moment of a new question', async () => {
    const s = await open();
    void s.sitting.answer('exact');
    void s.sitting.answer('variant');
    expect(s.puts()).toHaveLength(1);
    s.clock.stepMs = 0;
    await s.stored();
    void s.sitting.answer('exact');
    expect(s.puts()).toHaveLength(1);
    s.clock.nowMs += 400;
    void s.sitting.answer('variant');
    expect(s.puts()).toHaveLength(2);
  });

  it('is taken when the clock was set back since the question came up', async () => {
    const s = await open();
    s.clock.nowMs -= 3_600_000;
    void s.sitting.answer('exact');
    expect(s.puts()).toHaveLength(1);
  });

  it('is turned down in words, and the question stays with nothing stored', async () => {
    const s = await open();
    void s.sitting.answer('exact');
    await s.server.last().refuse(refusal(400, 'invalid'));
    expect(s.at()).toBe('relation p1-a');
    expect(s.state()).toMatchObject({ saving: false, doubt: null });
    expect(s.state().said).toEqual({ kind: 'error', text: w.refused('invalid') });
    expect(s.server.lines()).toEqual([GET, PUT]);
  });

  it('that is the one stored already is not sent again', async () => {
    const s = await open([
      pair('p1', { listings: [listing('a', { relation: 'exact', prices: [] }), listing('b')] }),
    ]);
    s.sitting.back();
    s.sitting.change();
    await s.sitting.answer('exact');
    expect([s.puts().length, s.at()]).toEqual([0, 'relation b']);
  });
});

describe('an answer that may or may not be stored', () => {
  const failures = {
    'the server says not_saved': () => refusal(500, 'not_saved'),
    'no reply came': lost,
    'someone on the way gave up': () => refusal(504, 'http_504'),
    'the server says failed, which can be wrong': () => refusal(500, 'failed'),
    'the server says there is no such thing, which can be wrong': () => refusal(404, 'http_404'),
  };
  for (const [name, failure] of Object.entries(failures)) {
    it(`is looked up before the question is open again: ${name}`, async () => {
      const s = await open();
      void s.sitting.answer('exact');
      await s.server.last().refuse(failure());
      expect(s.server.lines()).toEqual([GET, PUT, GET]);
      expect(s.state().doubt).not.toBeNull();
      void s.sitting.answer('variant');
      s.sitting.on();
      expect([s.server.calls.length, s.at()]).toEqual([3, 'relation p1-a']);
      await s.server.last().answer(s.queue.sheet());
      expect(s.state().doubt).toBeNull();
      expect(s.state().said).toEqual({ kind: 'error', text: w.notSaved });
      expect(s.at()).toBe('relation p1-a');
    });
  }

  it('was stored after all: it goes on, and can be undone', async () => {
    const s = await open();
    void s.sitting.answer('exact');
    s.queue.store(s.sent());
    await s.server.last().refuse(lost());
    await s.server.last().answer(s.queue.sheet());
    expect([s.at(), s.state().said?.text]).toEqual(['relation p1-b', w.savedAfterAll]);
    await s.sitting.undo();
    expect(s.at()).toBe('relation p1-a');
  });

  it('is an answer that cannot be read: it is looked up too', async () => {
    const s = await open();
    void s.sitting.answer('exact');
    await s.server.last().answer(null);
    expect(s.server.lines()).toEqual([GET, PUT, GET]);
  });

  it('stays closed while what is stored cannot be read, until it was', async () => {
    const s = await open();
    void s.sitting.answer('exact');
    await s.server.last().refuse(lost());
    await s.server.last().refuse(lost());
    expect(s.state().doubt).toMatchObject({ looking: false });
    void s.sitting.answer('exact');
    expect(s.puts()).toHaveLength(1);
    void s.sitting.lookAgain();
    expect(s.state().doubt).toMatchObject({ looking: true });
    await s.server.last().answer(s.queue.sheet());
    expect(s.state().doubt).toBeNull();
    s.clock.nowMs += 1_000;
    void s.sitting.answer('exact');
    expect(s.puts()).toHaveLength(2);
  });

  it('stays closed and at hand when the file is not found either', async () => {
    const s = await open();
    void s.sitting.answer('exact');
    s.queue.store(s.sent());
    await s.server.last().refuse(refusal(404, 'not_found'));
    await s.server.last().refuse(refusal(404, 'not_found'));
    expect(s.state()).toMatchObject({ doubt: { looking: false, failed: w.notFound } });
    void s.sitting.lookAgain();
    await s.server.last().answer(s.queue.sheet());
    expect([s.at(), s.state().said?.text]).toEqual(['relation p1-b', w.savedAfterAll]);
  });

  it('is a third answer that is stored: both are shown and the person is asked', async () => {
    const s = await open();
    void s.sitting.answer('exact');
    s.queue.store({ ...s.sent(), value: 'bundle' } as SaveReviewAnswer);
    await s.server.last().refuse(lost());
    await s.server.last().answer(s.queue.sheet());
    expect(s.state().conflict).toMatchObject({ mine: 'exact' });
    expect(s.puts()).toHaveLength(1);
  });
});

describe('an answer that another tab gave meanwhile', () => {
  const meet = async () => {
    const s = await open();
    void s.sitting.answer('exact');
    s.queue.store({ ...s.sent(), value: 'bundle' } as SaveReviewAnswer);
    await s.server.last().refuse(conflict(s, 'p1-a'));
    return s;
  };

  it('is shown beside the person’s own, and nothing is sent by itself', async () => {
    const s = await meet();
    expect([s.at(), s.puts().length]).toEqual(['relation p1-a', 1]);
    expect(s.state().conflict).toMatchObject({ mine: 'exact' });
    expect(s.state().sheet?.pairs[0]?.listings[0]?.relation).toBe('bundle');
    void s.sitting.answer('variant');
    s.sitting.on();
    void s.sitting.undo();
    expect([s.at(), s.puts().length]).toEqual(['relation p1-a', 1]);
  });

  it('is kept when the person says so', async () => {
    const s = await meet();
    s.sitting.keepStored();
    expect([s.at(), s.puts().length, s.state().conflict]).toEqual(['relation p1-b', 1, null]);
  });

  it('is replaced only by a press, which says what it replaces', async () => {
    const s = await meet();
    void s.sitting.saveMine();
    expect(s.sent()).toEqual({ question: 'relation', id: 'p1-a', value: 'exact', was: 'bundle' });
    await s.stored();
    expect([s.at(), s.state().conflict]).toEqual(['relation p1-b', null]);
  });

  it('is no conflict when it says the same', async () => {
    const s = await open();
    void s.sitting.answer('exact');
    s.queue.store(s.sent());
    await s.server.last().refuse(conflict(s, 'p1-a'));
    expect([s.at(), s.state().conflict]).toEqual(['relation p1-b', null]);
  });

  it('took the question away: the sheet is read, and the person is put where it hung on', async () => {
    const s = await open([
      pair('p1', { listings: [listing('a', { relation: 'exact', prices: [price('a1')] })] }),
    ]);
    expect(s.at()).toBe('price a1');
    void s.sitting.answer('yes');
    s.queue.store({ question: 'relation', id: 'a', value: null, was: 'exact' });
    await s.server.last().refuse(refusal(404, 'not_found'));
    expect(s.server.last().line).toBe(GET);
    await s.server.last().answer(s.queue.sheet());
    expect([s.at(), s.state().said?.text]).toEqual(['relation a', w.heldBackNow]);
    expect(s.state()).toMatchObject({ doubt: null, conflict: null });
  });
});

describe('changing an answer after what it opened was shown', () => {
  for (const [name, prices] of [
    ['with prices', [price('a1')]],
    ['with none', []],
  ] as const) {
    it(`is a step of its own, for a listing ${name}`, async () => {
      const a = listing('a', { relation: 'exact', prices: [...prices] });
      const s = await open([pair('p1', { listings: [a, listing('b')] })]);
      while (s.at() !== 'relation a') s.sitting.back();
      void s.sitting.answer('variant');
      expect(s.puts()).toHaveLength(0);
      expect(s.state().said).toEqual({ kind: 'warn', text: w.pressChange });
      s.sitting.change();
      expect(s.state().unlocked).toBe(true);
      void s.sitting.answer('variant');
      expect(s.sent()).toEqual({ question: 'relation', id: 'a', value: 'variant', was: 'exact' });
      await s.stored();
      expect(s.state().unlocked).toBe(false);
    });
  }

  it('is one for a best offer once the headline is told', async () => {
    const done = pair('p1', {
      listings: [],
      bestOffer: { found: false },
      headline: { state: 'none' },
    });
    const s = await open([done]);
    s.sitting.back();
    void s.sitting.answer(null);
    expect([s.at(), s.puts().length]).toEqual(['best p1', 0]);
    s.sitting.change();
    s.sitting.leave();
    expect([s.at(), s.state().unlocked]).toEqual([null, false]);
  });

  it('is locked again after the person has moved', async () => {
    const s = await open([
      pair('p1', { listings: [listing('a', { relation: 'exact', prices: [] }), listing('b')] }),
    ]);
    s.sitting.back();
    s.sitting.change();
    s.sitting.on();
    s.sitting.back();
    expect([s.at(), s.state().unlocked]).toEqual(['relation a', false]);
  });

  it('is none for a price: it opened nothing', async () => {
    const a = listing('a', { relation: 'exact', prices: [price('a1', { answer: 'no' })] });
    const s = await open([pair('p1', { listings: [a, listing('b')] })]);
    s.sitting.back();
    void s.sitting.answer('yes');
    expect(s.sent()).toEqual({ question: 'price', id: 'a1', value: 'yes', was: 'no' });
  });
});

describe('changing an answer after the file may have been taken', () => {
  const a = listing('a', {
    relation: 'exact',
    prices: [price('a1', { answer: 'no' }), price('a2', { answer: 'no' })],
  });
  const early = { unfinishedExportAt: '2026-12-23T01:00:00.000Z' };
  /** Presses another answer at the price, twice: before and after asking to change it. */
  const atPrice = async (s: Sitting) => {
    while (s.at() !== 'price a1') s.sitting.back();
    void s.sitting.answer('yes');
    expect([s.puts().length, s.state().said?.text]).toEqual([0, w.pressChange]);
    s.sitting.change();
    void s.sitting.answer('yes');
    expect(s.sent()).toEqual({ question: 'price', id: 'a1', value: 'yes', was: 'no' });
  };

  it('is a step of its own for a price too, once it was taken in this sitting', async () => {
    const s = await open([pair('p1', { listings: [a, listing('b')] })]);
    void s.sitting.download(true);
    await s.server.last().answer({ kind: 'search_review' });
    await s.server.last().refuse(lost());
    await atPrice(s);
  });

  it('is one when the server says that it was taken early', async () => {
    const s = await open([pair('p1', { listings: [a, listing('b')] })]);
    void s.sitting.load();
    await s.server.last().answer(s.queue.sheet(early));
    await atPrice(s);
  });

  it('is one when every question is answered: nothing says whether it was taken then', async () => {
    const done = { bestOffer: { found: false }, headline: { state: 'none' } } as const;
    await atPrice(await open([pair('p1', { listings: [a], ...done })]));
  });

  it('is none for the first answer to a question that was open', async () => {
    const s = await open();
    void s.sitting.load();
    await s.server.last().answer(s.queue.sheet(early));
    void s.sitting.answer('exact');
    expect(s.puts()).toHaveLength(1);
  });

  it('is asked of an undo as well', async () => {
    const s = await open([
      pair('p1', {
        listings: [listing('a', { relation: 'exact', prices: [price('a1')] }), listing('b')],
      }),
    ]);
    void s.sitting.load();
    await s.server.last().answer(s.queue.sheet(early));
    await give(s, 'yes');
    await s.sitting.undo();
    expect([s.at(), s.puts().length, s.state().undoing]).toEqual(['price a1', 1, true]);
    void s.sitting.undo();
    expect(s.sent()).toMatchObject({ value: null, was: 'yes' });
  });
});

describe('undo', () => {
  it('puts a price back at once', async () => {
    const a = listing('a', { relation: 'exact', prices: [price('a1')] });
    const s = await open([pair('p1', { listings: [a, listing('b')] })]);
    await give(s, 'yes');
    void s.sitting.undo();
    expect(s.sent()).toEqual({ question: 'price', id: 'a1', value: null, was: 'yes' });
    await s.stored();
    expect([s.at(), s.state().said?.text]).toEqual(['price a1', w.undone]);
  });

  it('shows a relation with the warning first, and puts it back at the second press', async () => {
    const s = await open([pair('p1')], { prices: { 'p1-a': ['o1'] } });
    await give(s, 'exact');
    await s.sitting.undo();
    expect([s.at(), s.puts().length]).toEqual(['relation p1-a', 1]);
    expect(s.state()).toMatchObject({ unlocked: true, undoing: true });
    void s.sitting.undo();
    expect(s.sent()).toEqual({ question: 'relation', id: 'p1-a', value: null, was: 'exact' });
    await s.stored();
    expect(s.at()).toBe('relation p1-a');
    expect(s.state()).toMatchObject({ unlocked: false, undoing: false });
  });

  // Pressed twice at once, the second press is no answer to a warning nobody has read.
  for (const [name, before] of [
    ['from the next question', () => {}],
    ['from the answered question itself', (s: Sitting) => s.sitting.back()],
  ] as const) {
    it(`takes no second press in the first moment of the warning, ${name}`, async () => {
      const s = await open();
      await give(s, 'variant');
      before(s);
      s.clock.nowMs += 1_000;
      s.clock.stepMs = 0;
      void s.sitting.undo();
      void s.sitting.undo();
      expect([s.at(), s.puts().length]).toEqual(['relation p1-a', 1]);
      expect(s.state()).toMatchObject({ unlocked: true, undoing: true });
      s.clock.nowMs += 299;
      void s.sitting.undo();
      expect(s.puts()).toHaveLength(1);
      s.clock.nowMs += 1;
      void s.sitting.undo();
      expect(s.sent()).toMatchObject({ question: 'relation', value: null, was: 'variant' });
    });
  }

  it('steps back through the answers of this sitting, the last one first', async () => {
    const a = listing('a', { relation: 'exact', prices: [price('a1'), price('a2')] });
    const s = await open([pair('p1', { listings: [a, listing('b')] })]);
    await give(s, 'yes');
    await give(s, 'no');
    for (const id of ['a2', 'a1']) {
      void s.sitting.undo();
      expect(s.sent()).toMatchObject({ id, value: null });
      await s.stored();
    }
    await s.sitting.undo();
    expect(s.puts()).toHaveLength(4);
    expect(s.state().said?.text).toBe(w.nothingToUndo);
  });

  it('leaves alone an answer that is not the one this sitting gave', async () => {
    const a = listing('a', { relation: 'exact', prices: [price('a1')] });
    const s = await open([pair('p1', { listings: [a, listing('b')] })]);
    await give(s, 'yes');
    s.queue.store({ question: 'price', id: 'a1', value: 'no', was: 'yes' });
    void s.sitting.load();
    await s.server.last().answer(s.queue.sheet());
    await s.sitting.undo();
    expect([s.puts().length, s.state().said?.text]).toEqual([1, w.nothingToUndo]);
  });
});

describe('the best offer', () => {
  const only = () => pair('p1', { listings: [] });

  it('is sent as it was typed, in the currency of the market', async () => {
    const s = await open([only()]);
    s.sitting.typeOffer({ url: ' https://z.example/p ' });
    s.sitting.typeOffer({ amount: ' 1299.00' });
    void s.sitting.saveOffer();
    expect(s.sent().value).toEqual({
      found: true,
      url: 'https://z.example/p',
      decimal: '1299.00',
      currency: 'CAD',
    });
    await s.stored();
    expect(s.at()).toBeNull();
  });

  it('is not sent while it cannot be read as an amount, and stays as typed', async () => {
    const s = await open([only()]);
    s.sitting.typeOffer({ url: 'https://z.example/p', amount: '1.299,00' });
    void s.sitting.saveOffer();
    expect(s.puts()).toHaveLength(0);
    expect(s.state().offerProblem).toEqual({ field: 'amount', why: 'form' });
    expect(s.state().offers.p1).toEqual({ url: 'https://z.example/p', amount: '1.299,00' });
    s.sitting.typeOffer({ amount: '1299.00' });
    expect(s.state().offerProblem).toBeNull();
  });

  it('stays as typed when it is turned down, and when it was not stored', async () => {
    const s = await open([only()]);
    const typed = { url: 'https://z.example/p', amount: '12.00' };
    s.sitting.typeOffer(typed);
    void s.sitting.saveOffer();
    await s.server.last().refuse(refusal(400, 'invalid'));
    expect(s.state().offers.p1).toEqual(typed);
    s.clock.nowMs += 1_000;
    void s.sitting.saveOffer();
    await s.server.last().refuse(lost());
    await s.server.last().answer(s.queue.sheet());
    expect(s.state().offers.p1).toEqual(typed);
  });

  it('does not go on past two answers that cannot both be so', async () => {
    const s = await open([only()], { headlines: { p1: true } });
    await give(s, { found: false });
    expect(s.at()).toBe('headline p1');
    await give(s, 'yes');
    expect([s.at(), s.state().said]).toEqual([
      'headline p1',
      { kind: 'warn', text: w.contradiction },
    ]);
  });
});

describe('a note', () => {
  it('is saved beside the question, which stays, and blanks are none', async () => {
    const s = await open();
    s.sitting.typeNote('p1-a', ' the 2 GB one ');
    void s.sitting.saveNote('listing_note', 'p1-a');
    expect(s.sent()).toEqual({
      question: 'listing_note',
      id: 'p1-a',
      value: ' the 2 GB one ',
      was: null,
    });
    await s.stored();
    expect([s.at(), s.state().said?.text, s.state().notes]).toEqual([
      'relation p1-a',
      w.noteSaved,
      {},
    ]);
    s.sitting.typeNote('p1-a', '  ');
    void s.sitting.saveNote('listing_note', 'p1-a');
    expect(s.sent()).toMatchObject({ value: null, was: ' the 2 GB one ' });
  });

  it('that is not saved is kept while the person answers and moves', async () => {
    const s = await open();
    s.sitting.typeNote('p1-a', 'half');
    await give(s, 'exact');
    expect(s.state().notes).toEqual({ 'p1-a': 'half' });
    // Typed back to what is stored, it is nothing to save.
    s.sitting.typeNote('p1-a', '');
    expect(s.state().notes).toEqual({});
  });

  it('that meets another is shown beside it as an answer is', async () => {
    const s = await open();
    s.sitting.typeNote('p1-a', 'mine');
    void s.sitting.saveNote('listing_note', 'p1-a');
    s.queue.store({ ...s.sent(), value: 'theirs' } as SaveReviewAnswer);
    await s.server.last().refuse(conflict(s, 'p1-a'));
    expect(s.state().conflict).toMatchObject({ mine: 'mine', question: 'listing_note' });
    s.sitting.keepStored();
    expect([s.at(), s.state().notes]).toEqual(['relation p1-a', {}]);
  });
});

describe('leaving a price blank', () => {
  const data = read({ inVisibleText: null });
  const cad = (amountMinor: number) => ({ amountMinor, currency: 'CAD' }) as const;
  const two = [price('a1', { read: data }), price('a2', { read: data, price: cad(29_900) })];
  const at = (over: Parameters<typeof listing>[1] = {}) =>
    open([pair('p1', { listings: [listing('a', { relation: 'exact', prices: two, ...over })] })]);
  const WHY = 'no visible text of a page was read.';
  const DRAFT = `1299.00 CAD left blank: ${WHY}`;
  const SECOND = `299.00 CAD left blank: ${WHY}`;

  it('opens the note with a draft first, and stores nothing yet', async () => {
    const s = await at();
    void s.sitting.leaveBlank();
    expect([s.at(), s.puts().length]).toEqual(['price a1', 0]);
    expect(s.state()).toMatchObject({ noteOpen: true, toNote: true, notes: { a: DRAFT } });
    expect(s.state().leaving).not.toBeNull();
  });

  it('saves the note, then the price as left, and goes on to the next open question', async () => {
    const s = await at();
    void s.sitting.leaveBlank();
    void s.sitting.saveAndLeave();
    expect(s.sent()).toEqual({ question: 'listing_note', id: 'a', value: DRAFT, was: null });
    await s.stored();
    expect(s.sent()).toEqual({ question: 'price', id: 'a1', value: 'left', was: null });
    expect([s.at(), s.state().saving]).toEqual(['price a1', true]);
    await s.stored();
    expect([s.at(), s.puts().length, s.state().said?.text]).toEqual(['price a2', 2, w.saved]);
    expect(s.state()).toMatchObject({ leaving: null, saving: false });
    expect(s.state().notes).toEqual({});
    expect(s.state().sheet?.progress.prices).toEqual({ answered: 0, left: 1, shown: 2 });
  });

  it('is one press where the note says already why this price is blank', async () => {
    for (const note of [DRAFT, `2 TB one\n1299.00 CAD left blank:\nsee the page\n${SECOND}`]) {
      const s = await at({ note });
      void s.sitting.leaveBlank();
      expect(s.sent()).toEqual({ question: 'price', id: 'a1', value: 'left', was: null });
      await s.stored();
      expect([s.at(), s.puts().length]).toEqual(['price a2', 1]);
    }
  });

  it('has a line of its own in a note that says nothing of this price', async () => {
    const others = [
      '2 TB one, no box',
      SECOND,
      `1${DRAFT}`,
      '1299.00 USD left blank: why',
      `not so: ${DRAFT}`,
      '1299.00 CAD is what it asked',
    ];
    for (const note of others) {
      const s = await at({ note });
      void s.sitting.leaveBlank();
      expect([s.puts().length, s.state().notes.a]).toEqual([0, `${note}\n${DRAFT}`]);
      void s.sitting.saveAndLeave();
      expect(s.sent()).toMatchObject({ value: `${note}\n${DRAFT}`, was: note });
    }
  });

  it('names each price of a listing that is left, the second as the first', async () => {
    const s = await at();
    // Of the second alone, the note would be taken for a word on 1299.00: it ends in the same digits.
    s.sitting.on();
    void s.sitting.leaveBlank();
    for (const id of ['a2', 'a1']) {
      void s.sitting.saveAndLeave();
      await s.stored();
      expect(s.sent()).toMatchObject({ question: 'price', id, value: 'left' });
      await s.stored();
      s.sitting.toOpen();
      while (id === 'a2' && s.at() !== 'price a1') s.sitting.back();
      void s.sitting.leaveBlank();
    }
    expect(s.queue.pairs[0]?.listings[0]).toMatchObject({
      note: `${SECOND}\n${DRAFT}`,
      prices: [{ answer: 'left' }, { answer: 'left' }],
    });
  });

  it('never leaves one price with the note begun at another', async () => {
    const [first, second] = [
      price('a1', { price: cad(8_825) }),
      price('a2', { price: cad(7_700) }),
    ];
    const s = await at({ prices: [first, second] });
    void s.sitting.leaveBlank();
    s.sitting.typeNote('a', `${s.state().notes.a}hm`);
    s.sitting.on();
    void s.sitting.leaveBlank();
    expect(s.state().notes.a).toBe('88.25 CAD left blank: hm\n77.00 CAD left blank: ');
    void s.sitting.saveAndLeave();
    expect([s.puts().length, s.state().said?.text]).toEqual([0, w.sayWhy]);
    s.sitting.typeNote('a', `${s.state().notes.a}a month’s price`);
    void s.sitting.saveAndLeave();
    await s.stored();
    expect(s.sent()).toMatchObject({ question: 'price', id: 'a2', value: 'left' });
    expect(s.queue.pairs[0]?.listings[0]?.note).toMatch(
      /^77\.00 CAD left blank: a month’s price$/m,
    );
  });

  it('goes on in what the person had typed, and gives that back when it is given up', async () => {
    const s = await at({ note: 'old' });
    s.sitting.typeNote('a', 'the page asked 5.00\n');
    void s.sitting.leaveBlank();
    const both = `the page asked 5.00\n${DRAFT}`;
    expect([s.puts().length, s.state().notes.a]).toEqual([0, both]);
    s.sitting.showNote(false);
    expect(s.state()).toMatchObject({ leaving: null, notes: { a: 'the page asked 5.00\n' } });
    void s.sitting.leaveBlank();
    void s.sitting.saveAndLeave();
    expect(s.sent()).toMatchObject({ value: both, was: 'old' });
    // What they took out is not brought back.
    const emptied = await at({ note: 'old' });
    emptied.sitting.typeNote('a', '');
    void emptied.sitting.leaveBlank();
    expect(emptied.state().notes.a).toBe(DRAFT);
  });

  it('writes its line once, and wants more than the line', async () => {
    const bare = '1299.00 CAD left blank:';
    for (const note of [bare, `old\n${bare}  \n\n${SECOND}`]) {
      const s = await at({ note });
      void s.sitting.leaveBlank();
      expect(s.state()).toMatchObject({ noteOpen: true, toNote: true, notes: {} });
      void s.sitting.saveAndLeave();
      expect([s.puts().length, s.state().said?.text]).toEqual([0, w.sayWhy]);
      s.sitting.typeNote('a', note.replace(bare, `${bare} gone`));
      s.sitting.showNote(false);
      void s.sitting.leaveBlank();
      expect(s.state().notes.a).toBe(note.replace(bare, `${bare} gone`));
      void s.sitting.saveAndLeave();
      expect(s.sent()).toMatchObject({ question: 'listing_note', was: note });
    }
  });

  it('says why as far as the file tells, and asks for the rest', async () => {
    const reasons = [
      // Also when a page was there, too large or too deep to parse, or its text was not kept.
      [data, 'no visible text of a page was read.'],
      // Of several pages, or of another one of the shop's when the listing's own was not there.
      [read({ inVisibleText: false }), 'the visible text that was read did not hold this price.'],
      [{ state: 'unreadable' }, 'what the shop answered cannot be shown.'],
      [read(), ''],
      [{ state: 'not_kept', why: 'lost' }, ''],
      [read({ inVisibleText: null, excerpts: [] }), ''],
      [read({ inVisibleText: false, excerpts: [] }), ''],
    ] as const;
    for (const [shop, why] of reasons) {
      const s = await at({ prices: [price('a1', { read: shop })] });
      void s.sitting.leaveBlank();
      expect(s.state().notes.a).toBe(`1299.00 CAD left blank: ${why}`);
      void s.sitting.saveAndLeave();
      expect(s.puts()).toHaveLength(why === '' ? 0 : 1);
      if (why !== '') continue;
      expect(s.state().said).toEqual({ kind: 'warn', text: w.sayWhy });
      s.sitting.typeNote('a', '  ');
      void s.sitting.saveAndLeave();
      expect(s.puts()).toHaveLength(0);
      s.sitting.typeNote('a', 'a month’s price?');
      void s.sitting.saveAndLeave();
      expect(s.puts()).toHaveLength(1);
    }
  });

  it('names an amount with the decimals of its currency', async () => {
    for (const [currency, amount] of [
      ['JPY', '129900 JPY'],
      ['KWD', '129.900 KWD'],
    ] as const) {
      const s = await at({ prices: [price('a1', { price: { amountMinor: 129_900, currency } })] });
      void s.sitting.leaveBlank();
      expect(s.state().notes.a).toBe(`${amount} left blank: `);
    }
  });

  it('keeps what is typed on while the note is being saved', async () => {
    const s = await at();
    void s.sitting.leaveBlank();
    void s.sitting.saveAndLeave();
    s.sitting.typeNote('a', `${DRAFT} No box.`);
    await s.stored();
    await s.stored();
    expect(s.queue.pairs[0]?.listings[0]).toMatchObject({
      note: DRAFT,
      prices: [{ answer: 'left' }, { answer: null }],
    });
    expect(s.state().notes).toEqual({ a: `${DRAFT} No box.` });
  });

  it('does nothing more at a second press, nor in the first moment of a question', async () => {
    const s = await at();
    void s.sitting.leaveBlank();
    s.sitting.typeNote('a', 'mine');
    void s.sitting.leaveBlank();
    expect([s.puts().length, s.state().notes.a]).toEqual([0, 'mine']);
    const noted = await at({ note: DRAFT });
    noted.sitting.on();
    noted.sitting.back();
    noted.clock.stepMs = 0;
    void noted.sitting.leaveBlank();
    expect(noted.puts()).toHaveLength(0);
  });

  it('is given up by an answer, by moving and by closing the note: a draft nobody changed goes', async () => {
    const ways = [
      (s: Sitting) => give(s, 'yes'),
      (s: Sitting) => s.sitting.on(),
      (s: Sitting) => s.sitting.showNote(false),
    ];
    for (const way of ways) {
      const s = await at();
      void s.sitting.leaveBlank();
      await way(s);
      expect([s.state().leaving, s.state().notes]).toEqual([null, {}]);
      const typed = await at();
      void typed.sitting.leaveBlank();
      typed.sitting.typeNote('a', 'mine');
      await way(typed);
      expect([typed.state().leaving, typed.state().notes]).toEqual([null, { a: 'mine' }]);
    }
  });

  it('leaves a harmless note when it fails between the two, and one press does it then', async () => {
    const s = await at();
    void s.sitting.leaveBlank();
    void s.sitting.saveAndLeave();
    await s.stored();
    await s.server.last().refuse(refusal(400, 'invalid'));
    // What is stored cannot be read either: the question is open again all the same.
    await s.server.last().refuse(lost());
    expect(s.at()).toBe('price a1');
    expect(s.state()).toMatchObject({ leaving: null, saving: false, said: { kind: 'error' } });
    expect(s.state().notes).toEqual({});
    void s.sitting.leaveBlank();
    expect(s.sent()).toMatchObject({ question: 'price', value: 'left' });
  });

  it('is refused when the note was emptied in another tab: that is read, and it can go on', async () => {
    const s = await at({ note: DRAFT });
    s.queue.store({ question: 'listing_note', id: 'a', value: null, was: DRAFT });
    void s.sitting.leaveBlank();
    await s.server.last().refuse(refusal(400, 'invalid'));
    expect([s.server.last().line, s.state().saving]).toEqual([GET, true]);
    await s.server.last().answer(s.queue.sheet());
    expect([s.at(), s.state().saving]).toEqual(['price a1', false]);
    expect(s.state().said).toEqual({ kind: 'error', text: w.refused('invalid') });
    // The very words that were there can be saved again.
    void s.sitting.leaveBlank();
    void s.sitting.saveAndLeave();
    expect(s.sent()).toEqual({ question: 'listing_note', id: 'a', value: DRAFT, was: null });
  });

  it('cannot come back by an undo without its note, and is not in the way of the undo before', async () => {
    const s = await at({ note: SECOND });
    await give(s, 'unclear');
    void s.sitting.leaveBlank();
    await s.stored();
    s.sitting.toLeft();
    await give(s, 'yes');
    s.queue.store({ question: 'listing_note', id: 'a', value: null, was: SECOND });
    void s.sitting.undo();
    expect(s.sent()).toEqual({ question: 'price', id: 'a2', value: 'left', was: 'yes' });
    await s.server.last().refuse(refusal(400, 'invalid'));
    await s.server.last().answer(s.queue.sheet());
    expect(s.state().said?.text).toBe(w.refused('invalid'));
    void s.sitting.undo();
    expect(s.sent()).toEqual({ question: 'price', id: 'a1', value: null, was: 'unclear' });
  });

  it('goes on after a note that was stored after all, and stays when it was not', async () => {
    for (const wasStored of [true, false]) {
      const s = await at();
      void s.sitting.leaveBlank();
      void s.sitting.saveAndLeave();
      if (wasStored) s.queue.store(s.sent());
      await s.server.last().refuse(lost());
      await s.server.last().answer(s.queue.sheet());
      expect(s.at()).toBe('price a1');
      expect(s.puts().map((p) => p.question)).toEqual(
        wasStored ? ['listing_note', 'price'] : ['listing_note'],
      );
      if (!wasStored) expect(s.state()).toMatchObject({ notes: { a: DRAFT }, doubt: null });
      if (!wasStored) expect(s.state().leaving).not.toBeNull();
    }
  });

  it('says that it replaces what was on the screen, not what came with the note', async () => {
    const s = await at();
    void s.sitting.leaveBlank();
    void s.sitting.saveAndLeave();
    s.queue.store({ question: 'price', id: 'a1', value: 'yes', was: null });
    await s.stored();
    expect(s.sent()).toEqual({ question: 'price', id: 'a1', value: 'left', was: null });
    await s.server.last().refuse(conflict(s, 'a1'));
    expect(s.state().conflict).toMatchObject({ mine: 'left', was: 'yes' });
  });

  it('meets another note: theirs is kept, or mine is saved and the price left', async () => {
    const meet = async () => {
      const s = await at();
      void s.sitting.leaveBlank();
      void s.sitting.saveAndLeave();
      s.queue.store({ ...s.sent(), value: 'theirs' } as SaveReviewAnswer);
      await s.server.last().refuse(conflict(s, 'a'));
      return s;
    };
    const kept = await meet();
    kept.sitting.keepStored();
    expect([kept.at(), kept.puts().length, kept.state().leaving]).toEqual(['price a1', 1, null]);
    void kept.sitting.leaveBlank();
    expect([kept.puts().length, kept.state().notes.a]).toEqual([1, `theirs\n${DRAFT}`]);
    const mine = await meet();
    void mine.sitting.saveMine();
    await mine.stored();
    expect(mine.sent()).toMatchObject({ question: 'price', value: 'left' });
  });

  it('is not offered again after it was read anew, and takes a first answer like any other', async () => {
    const s = await at({
      note: 'n',
      prices: [price('a1', { answer: 'left' }), price('a2', { answer: 'yes' })],
    });
    expect(s.at()).toBe('best p1');
    s.sitting.toLeft();
    expect(s.at()).toBe('price a1');
    void s.sitting.answer('yes');
    expect(s.sent()).toEqual({ question: 'price', id: 'a1', value: 'yes', was: 'left' });
  });

  it('is changed after a warning when the file may have been taken, and by b too', async () => {
    const s = await at({ note: 'n', prices: [price('a1', { answer: 'left' }), price('a2')] });
    void s.sitting.load();
    await s.server.last().answer(s.queue.sheet({ unfinishedExportAt: READ_AT }));
    s.sitting.back();
    void s.sitting.answer('yes');
    expect([s.at(), s.puts().length, s.state().said?.text]).toEqual(['price a1', 0, w.pressChange]);
    const given = await at({ note: 'n', prices: [price('a1', { answer: 'yes' }), price('a2')] });
    void given.sitting.load();
    await given.server.last().answer(given.queue.sheet({ unfinishedExportAt: READ_AT }));
    given.sitting.back();
    void given.sitting.leaveBlank();
    expect([given.puts().length, given.state().said?.text]).toEqual([0, w.pressChange]);
  });

  it('is of a first offer too, with the note of its product', async () => {
    const s = await open([pair('p1', { listings: [] })], { headlines: { p1: true } });
    await give(s, { found: false });
    void s.sitting.leaveBlank();
    s.sitting.typeNote('p1', 'the page asked 5.00');
    void s.sitting.saveAndLeave();
    expect(s.sent()).toMatchObject({ question: 'pair_note', id: 'p1' });
    await s.stored();
    expect(s.sent()).toEqual({ question: 'headline', id: 'p1', value: 'left', was: null });
    await s.stored();
    expect(s.at()).toBeNull();
  });

  it('is nowhere else, and not in a file of format 5', async () => {
    const s = await open();
    void s.sitting.leaveBlank();
    expect([s.puts().length, s.state().leaving]).toEqual([0, null]);
    const five = await at({ note: 'n' });
    void five.sitting.load();
    await five.server.last().answer(five.queue.sheet({ formatVersion: 5 }));
    void five.sitting.leaveBlank();
    expect([five.puts().length, five.state().leaving]).toEqual([0, null]);
  });
});

describe('taking an answer back', () => {
  const at = async (answer: 'yes' | 'left', over: Partial<ReviewSheet> = {}) => {
    const a = listing('a', { relation: 'exact', note: 'n', prices: [price('a1', { answer })] });
    const s = await open([pair('p1', { listings: [a, listing('b')] })]);
    void s.sitting.load();
    await s.server.last().answer(s.queue.sheet(over));
    s.sitting.back();
    expect(s.at()).toBe('price a1');
    return s;
  };

  it('stays at the question, which is open then, and an undo puts the answer back', async () => {
    for (const formatVersion of [5, 6] as const) {
      const s = await at('yes', { formatVersion });
      void s.sitting.takeBack();
      expect(s.sent()).toEqual({ question: 'price', id: 'a1', value: null, was: 'yes' });
      await s.stored();
      expect([s.at(), s.state().said?.text]).toEqual(['price a1', w.takenBack]);
      expect(s.state().sheet?.progress.prices).toEqual({ answered: 0, left: 0, shown: 1 });
      void s.sitting.undo();
      expect(s.sent()).toEqual({ question: 'price', id: 'a1', value: 'yes', was: null });
    }
  });

  it('is of a price left blank too', async () => {
    const s = await at('left');
    void s.sitting.takeBack();
    expect(s.sent()).toMatchObject({ value: null, was: 'left' });
  });

  it('warns first when the file may have been taken, and not twice in one moment', async () => {
    const s = await at('yes', { unfinishedExportAt: READ_AT });
    s.clock.nowMs += 1_000;
    s.clock.stepMs = 0;
    void s.sitting.takeBack();
    void s.sitting.takeBack();
    expect([s.puts().length, s.state().unlocked]).toEqual([0, true]);
    s.clock.nowMs += 300;
    void s.sitting.takeBack();
    expect(s.sent()).toMatchObject({ value: null, was: 'yes' });
  });

  it('is of no relation and no best offer: a blank would hide what they opened', async () => {
    const s = await at('yes');
    s.sitting.back();
    expect(s.at()).toBe('relation a');
    void s.sitting.takeBack();
    expect([s.puts().length, s.state().unlocked]).toEqual([0, false]);
    const open_ = await at('yes');
    void open_.sitting.takeBack();
    await open_.stored();
    void open_.sitting.takeBack();
    expect(open_.puts()).toHaveLength(1);
  });
});

describe('a reply that comes while a note is being written', () => {
  const goOn = `${w.saved} ${w.goOnAfterNote}`;
  const early = { unfinishedExportAt: READ_AT };

  it('leaves the question where it is, alike whether a price follows or none', async () => {
    const seen = async (behind: Behind) => {
      const s = await open([pair('p1')], behind);
      void s.sitting.answer('exact');
      s.note.hasFocus = true;
      s.sitting.typeNote('p1-a', '2 TB one, no box');
      const states: unknown[] = [];
      s.sitting.subscribe(() => {
        const { sheet: _, ...rest } = s.state();
        states.push(rest);
      });
      await s.stored();
      expect([s.at(), s.state().said]).toEqual(['relation p1-a', { kind: 'ok', text: goOn }]);
      expect(s.state()).toMatchObject({ saving: false, notes: { 'p1-a': '2 TB one, no box' } });
      expect(s.puts()).toHaveLength(1);
      return { states, clock: s.clock.nowMs, requests: s.server.lines() };
    };
    expect(await seen({})).toEqual(await seen({ prices: { 'p1-a': ['o1'] } }));
  });

  it('goes on with “On”, and an undo knows the answer', async () => {
    const s = await open([pair('p1')], { prices: { 'p1-a': ['o1'] } });
    void s.sitting.answer('exact');
    s.note.hasFocus = true;
    await s.stored();
    s.note.hasFocus = false;
    s.sitting.on();
    expect([s.at(), s.state().said]).toEqual(['price o1', null]);
    await s.sitting.undo();
    expect(s.state()).toMatchObject({ undoing: true, at: { id: 'p1-a' } });
  });

  it('goes to the next question as ever when the focus is elsewhere', async () => {
    const s = await open();
    void s.sitting.answer('exact');
    s.note.hasFocus = true;
    s.sitting.typeNote('p1-a', 'half');
    s.note.hasFocus = false;
    await s.stored();
    expect([s.at(), s.state().said?.text]).toEqual(['relation p1-b', w.saved]);
  });

  /** Written when the reply was lost; by the time of the next one, the field is not there. */
  const lose = async () => {
    const s = await open();
    void s.sitting.answer('exact');
    s.note.hasFocus = true;
    s.sitting.typeNote('p1-a', '2 TB');
    const sent = s.sent();
    await s.server.last().refuse(lost());
    s.note.hasFocus = false;
    return { ...s, first: sent };
  };

  it('that was lost brings the same question back, and the note with the focus', async () => {
    const s = await lose();
    expect(s.state()).toMatchObject({ toNote: false, doubt: { looking: true } });
    s.queue.store(s.first);
    await s.server.last().answer(s.queue.sheet());
    expect([s.at(), s.state().said?.text]).toEqual([
      'relation p1-a',
      `${w.savedAfterAll} ${w.goOnAfterNote}`,
    ]);
    expect(s.state()).toMatchObject({ doubt: null, toNote: true, notes: { 'p1-a': '2 TB' } });
    expect(s.puts()).toHaveLength(1);
  });

  it('that was lost twice, or stored nothing, does so too', async () => {
    const s = await lose();
    await s.server.last().refuse(lost());
    void s.sitting.lookAgain();
    await s.server.last().answer(s.queue.sheet());
    expect([s.at(), s.state().said?.text]).toEqual(['relation p1-a', w.notSaved]);
    expect(s.state()).toMatchObject({ toNote: true, notes: { 'p1-a': '2 TB' } });
  });

  it('that met another answer goes back to the note, whichever is kept', async () => {
    for (const keeps of ['theirs', 'mine'] as const) {
      const s = await open();
      void s.sitting.answer('exact');
      s.note.hasFocus = true;
      s.sitting.typeNote('p1-a', '2 TB');
      s.queue.store({ ...s.sent(), value: 'bundle' } as SaveReviewAnswer);
      await s.server.last().refuse(conflict(s, 'p1-a'));
      s.note.hasFocus = false;
      expect(s.state().toNote).toBe(false);
      if (keeps === 'theirs') s.sitting.keepStored();
      else {
        void s.sitting.saveMine();
        await s.stored();
      }
      expect(s.at()).toBe('relation p1-a');
      expect(s.state()).toMatchObject({ conflict: null, toNote: true, notes: { 'p1-a': '2 TB' } });
    }
  });

  it('opens no page of the shop for an “o” typed while the note is not there', async () => {
    const s = await lose();
    s.sitting.openPage();
    expect(s.opened).toEqual([]);
    await s.server.last().answer(s.queue.sheet());
    s.sitting.openPage();
    expect(s.opened).toHaveLength(1);
  });

  it('to an undo leaves the question where it is, and says what became of the answer', async () => {
    const a = listing('a', { relation: 'exact', prices: [price('a1')] });
    const s = await open([pair('p1', { listings: [a, listing('b')] })]);
    await give(s, 'yes');
    expect(s.at()).toBe('relation b');
    void s.sitting.undo();
    s.note.hasFocus = true;
    s.sitting.typeNote('b', '2 TB');
    await s.stored();
    expect([s.at(), s.state().said?.text]).toEqual(['relation b', w.undoneElsewhere]);
    expect(s.state().sheet?.progress.prices.answered).toBe(0);
    // It is taken back once: the next undo is of the answer before it.
    s.note.hasFocus = false;
    await s.sitting.undo();
    expect([s.puts().length, s.state().said?.text]).toEqual([2, w.nothingToUndo]);
  });

  it('to the undo of the answer that is up says so as ever', async () => {
    const a = listing('a', { relation: 'exact', prices: [price('a1')] });
    const s = await open([pair('p1', { listings: [a, listing('b')] })]);
    void s.sitting.load();
    await s.server.last().answer(s.queue.sheet(early));
    await give(s, 'yes');
    await s.sitting.undo();
    void s.sitting.undo();
    s.note.hasFocus = true;
    await s.stored();
    expect([s.at(), s.state().said?.text]).toEqual(['price a1', w.undone]);
  });

  it('that leaves a price blank does not take the note away either', async () => {
    const note = '1299.00 CAD left blank: n';
    const a = listing('a', { relation: 'exact', note, prices: [price('a1'), price('a2')] });
    const s = await open([pair('p1', { listings: [a] })]);
    void s.sitting.leaveBlank();
    s.note.hasFocus = true;
    await s.stored();
    expect([s.at(), s.state().said?.text]).toEqual(['price a1', goOn]);
  });
});

describe('moving', () => {
  it('goes through every question that is shown, to the end and back', async () => {
    const s = await open([
      pair('p1', { listings: [listing('a', { relation: 'exact', prices: [price('a1')] })] }),
    ]);
    const seen = [s.at()];
    for (let i = 0; i < 3; i++) {
      s.sitting.on();
      seen.push(s.at());
    }
    expect(seen).toEqual(['price a1', 'best p1', null, null]);
    for (let i = 0; i < 4; i++) s.sitting.back();
    expect(s.at()).toBe('relation a');
    s.sitting.toOpen();
    expect(s.at()).toBe('price a1');
    expect(s.server.lines()).toEqual([GET]);
  });

  it('opens the page of the listing, and only one of the web', async () => {
    const s = await open([
      pair('p1', { listings: [listing('a'), listing('b', { url: 'javascript:alert(1)' })] }),
    ]);
    s.sitting.openPage();
    s.sitting.on();
    s.sitting.openPage();
    s.sitting.on();
    s.sitting.openPage();
    expect(s.opened).toEqual(['https://a.example/p']);
  });
});

describe('the file with the answers', () => {
  const done = () =>
    pair('p1', { listings: [], bestOffer: { found: false }, headline: { state: 'none' } });
  const EXPORT = `${GET}/export`;

  it('is asked for by a press alone, and given to the browser as it came', async () => {
    const s = await open([done()]);
    expect(s.server.lines()).toEqual([GET]);
    void s.sitting.download();
    expect(s.server.last().line).toBe(EXPORT);
    await s.server.last().answer({ kind: 'search_review', products: [] });
    expect(s.files).toEqual([
      { name: 'review.json', text: '{\n  "kind": "search_review",\n  "products": []\n}\n' },
    ]);
    expect(s.state().fileSaid).toEqual({ kind: 'ok', text: w.downloaded });
  });

  it('is not asked for while a question is open, before the person was warned', async () => {
    const s = await open();
    void s.sitting.download();
    expect([s.server.lines(), s.state().askUnfinished]).toEqual([[GET], true]);
    s.sitting.notNow();
    expect([s.server.lines(), s.state().askUnfinished]).toEqual([[GET], false]);
    void s.sitting.download();
    void s.sitting.download(true);
    expect(s.server.last().line).toBe(`${EXPORT}?unfinished=true`);
    await s.server.last().answer({ kind: 'search_review' });
    expect(s.files).toHaveLength(1);
    // When it was first taken early is the server's to say.
    expect(s.server.last().line).toBe(GET);
    await s.server.last().answer(s.queue.sheet({ unfinishedExportAt: '2026-12-23T01:00:00.000Z' }));
    expect(s.state().sheet?.unfinishedExportAt).toBe('2026-12-23T01:00:00.000Z');
  });

  it('may be recorded as taken though it did not come: what the server keeps is shown', async () => {
    const s = await open();
    void s.sitting.download(true);
    await s.server.last().refuse(lost());
    expect(s.server.last().line).toBe(GET);
    await s.server.last().answer(s.queue.sheet({ unfinishedExportAt: '2026-12-23T01:00:00.000Z' }));
    expect(s.state().sheet?.unfinishedExportAt).toBe('2026-12-23T01:00:00.000Z');
    expect(s.state().fileSaid?.kind).toBe('error');
  });

  it('was open in another tab: the warning comes then', async () => {
    const s = await open([done()]);
    void s.sitting.download();
    await s.server.last().refuse(refusal(409, 'unfinished'));
    expect([s.state().askUnfinished, s.files.length]).toEqual([true, 0]);
  });

  it('did not come: that is said, and nothing is saved', async () => {
    const s = await open([done()]);
    void s.sitting.download();
    await s.server.last().refuse(refusal(500, 'failed'));
    expect(s.state()).toMatchObject({ fileSaid: { kind: 'error', text: 'failed' }, taking: false });
    void s.sitting.download();
    await s.server.last().answer(null);
    expect([s.state().fileSaid?.text, s.files.length]).toEqual([w.unread, 0]);
  });
});
