// What a sitting does with every way a save can end. The server is stood in for by hand: `store` is
// what it keeps, and a test says what becomes of each request.
import type { SaveReviewAnswer } from '@agentic-dasher/shared';
import { describe, expect, it } from 'vitest';
import { refusal } from '../chat/fixtures.ts';
import { ApiFailure } from '../http.ts';
import { type Behind, FILE, fakeDeps, listing, pair, price, Queue } from './fixtures.ts';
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
