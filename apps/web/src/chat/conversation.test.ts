import type { ConversationResponse } from '@agentic-dasher/shared';
import { beforeEach, describe, expect, it } from 'vitest';
import { ERRORS_BEFORE_GIVING_UP, GIVE_UP_AFTER_MS } from '../search/follow.ts';
import { t } from '../strings.ts';
import { ConversationController, inProgress, stateLine } from './conversation.ts';
import {
  answered,
  asked,
  card,
  conversation,
  doorAnswer,
  FakeServer,
  refusal,
  settle,
} from './fixtures.ts';

const c = t.chat;
const READ = 'GET /chat/conversations/1';
const POST = 'POST /chat/conversations/1/messages';
const CANCEL = 'POST /chat/conversations/1/cancel';

let server: FakeServer;
let view: ConversationController;
const state = () => view.state();
const line = () => stateLine(state());

beforeEach(() => {
  server = new FakeServer();
  view = new ConversationController(1, server.deps);
  view.start();
});

const running = (id: number, before: ConversationResponse['messages'] = []) =>
  conversation([...before, asked(id, { reply: 'running' })], { run: { answers: id } });
const block = (answers: number, ...tools: [string, 'running' | 'done' | 'refused'][]) => ({
  answers,
  tools: tools.map(([name, state]) => ({ name, state, searchRunId: null, proposalId: null })),
});
const posted = (id: number) => ({
  message: asked(id, { reply: 'running' }),
  run: { answers: id },
});

describe('what the stream says and what is read (requirement 8)', () => {
  it('shows what the answer is doing, by the kind of tool, and never a word of it', async () => {
    await server.last().answer(running(1));
    expect(server.stream().path).toBe('/chat/conversations/1/events');
    // Before the stream has said anything, no more is claimed than is known.
    expect(line()).toBe(c.progressWriting);
    await server.stream().send('block', block(1));
    expect(line()).toBe(c.progressAsking);
    await server.stream().send('block', block(1, ['search_products', 'running']));
    expect(line()).toBe(c.tool.search_products);
    await server.stream().send('block', block(1, ['search_products', 'done']));
    expect(line()).toBe(c.progressAsking);
    await server.stream().send('block', block(1, ['of_a_newer_server', 'running']));
    expect(line()).toBe(c.toolUnknown);
  });

  it('reads the stored conversation at the end, and says that the answer has ended', async () => {
    await server.last().answer(running(1));
    await server.stream().send('end', { messageId: 2 });
    expect(server.stream().closed).toBe(true);
    expect([line(), inProgress(state())]).toEqual([c.progressEnded, null]);
    expect(server.lines()).toEqual([READ, READ]);
    await server.last().answer(conversation([asked(1), answered(2)]));
    expect(line()).toBe(c.answerHere);
    expect(state().conversation?.messages).toHaveLength(2);
  });

  it('keeps on through errors, and gives up as the search board does', async () => {
    await server.last().answer(running(1));
    for (let i = 1; i < ERRORS_BEFORE_GIVING_UP; i++) await server.stream().fail(false);
    expect(server.stream().closed).toBe(false);
    server.nowMs = GIVE_UP_AFTER_MS;
    await server.stream().fail(false);
    expect(server.stream().closed).toBe(true);
    expect([state().gaveUp, line()]).toEqual([true, c.progressUnfollowed]);
    // The read finds the same answer still going: it is not followed again by itself.
    await server.last().answer(running(1));
    expect(server.streams).toHaveLength(1);
    view.refollow();
    expect(server.streams).toHaveLength(2);
    expect([state().gaveUp, state().following]).toEqual([false, 1]);
  });

  it('a message between errors starts their count again', async () => {
    await server.last().answer(running(1));
    for (let i = 1; i < ERRORS_BEFORE_GIVING_UP; i++) await server.stream().fail(false);
    await server.stream().send('block', block(1));
    server.nowMs = GIVE_UP_AFTER_MS;
    await server.stream().fail(false);
    expect(server.stream().closed).toBe(false);
  });

  it('a refused stream is closed, read once, and says why when too many are open', async () => {
    server.status = 429;
    await server.last().answer(running(1));
    await server.stream().fail(true);
    expect(server.lines()).toEqual([READ, READ]);
    await server.last().answer(running(1));
    expect(state().streamError?.text).toBe(c.error.too_many_streams);
    expect(server.streams).toHaveLength(1);
    expect(server.lines()).toEqual([READ, READ]);
  });

  it('a stream with nothing to follow (204) is just read', async () => {
    await server.last().answer(running(1));
    await server.stream().fail(true);
    await server.last().answer(conversation([asked(1, { reply: 'none' })]));
    expect([state().streamError, state().gaveUp, inProgress(state())]).toEqual([null, false, null]);
  });

  it('a message it cannot read stops the live view and reads what is stored, once', async () => {
    for (const bad of ['{', { answers: 1 }, { answers: 1, tools: [], text: 'x' }]) {
      server = new FakeServer();
      view = new ConversationController(1, server.deps);
      view.start();
      await server.last().answer(running(1));
      await server.stream().send('block', bad);
      expect([server.stream().closed, state().gaveUp]).toEqual([true, true]);
      await server.last().answer(running(1));
      expect(server.streams).toHaveLength(1);
      expect(server.lines()).toEqual([READ, READ]);
    }
  });

  it('a snapshot of a later answer leads to a read, and that one is followed', async () => {
    await server.last().answer(running(1));
    await server.stream().send('block', block(3, ['list_watches', 'running']));
    expect(state().progress).toBeNull();
    await server.last().answer(running(3, [asked(1), answered(2)]));
    expect([server.streams.length, state().following]).toEqual([2, 3]);
  });

  it('a read that comes late changes nothing', async () => {
    const [first] = server.calls;
    void view.read();
    await server.last().answer(conversation([asked(1), answered(2)]));
    await first?.answer(conversation([]));
    expect(state().conversation?.messages).toHaveLength(2);
    await first?.refuse(refusal(404, 'not_found'));
    expect(state().notFound).toBe(false);
  });

  it('a read that fails keeps what was shown', async () => {
    await server.last().answer(conversation([asked(1), answered(2)]));
    void view.read();
    await server.last().refuse(refusal(503, 'busy'));
    expect(state().readError?.text).toBe(c.error.busy);
    expect(state().conversation?.messages).toHaveLength(2);
    void view.read();
    await server.last().answer(conversation([]));
    expect(state().readError).toBeNull();
  });

  it('nothing goes on once the view is gone, and it can come back', async () => {
    await server.last().answer(running(1));
    const stream = server.stream();
    view.dispose();
    expect(stream.closed).toBe(true);
    await stream.send('end', { messageId: 2 });
    expect(server.lines()).toEqual([READ]);
    view.start();
    await server.last().answer(running(1));
    expect(server.streams).toHaveLength(2);
  });
});

describe('sending (requirement 7)', () => {
  beforeEach(() => server.last().answer(conversation()));

  it('shows the message stored and follows its answer', async () => {
    const sent = view.send('hello');
    expect([server.last().line, server.last().body]).toEqual([POST, { text: 'hello' }]);
    expect(state().sending).toBe(true);
    await server.last().answer(posted(1));
    expect(server.last().line).toBe(READ);
    await server.last().answer(running(1));
    expect(server.streams).toHaveLength(1);
    expect(await sent).toBe(true);
    expect(state().conversation?.messages.map((m) => m.id)).toEqual([1]);
    expect([state().sending, state().following]).toEqual([false, 1]);
  });

  it('sends nothing while one is on its way', async () => {
    void view.send('hello');
    expect(await view.send('hello')).toBe(false);
    expect(server.lines()).toEqual([READ, POST]);
  });

  it('a read sent before the message does not take it away again', async () => {
    void view.read();
    const early = server.last();
    void view.send('hello');
    await server.last().answer(posted(1));
    await early.answer(conversation());
    expect(state().conversation?.messages.map((m) => m.id)).toEqual([1]);
  });

  it('a refusal says so, saves nothing and keeps what was typed', async () => {
    for (const [status, code, text] of [
      [400, 'invalid', c.sendInvalid],
      [503, 'busy', c.sendBusy],
      [401, 'unauthenticated', c.sendSignedOut],
      [413, 'payload_too_large', c.sendRefused],
      [429, 'http_429', c.sendRefused],
    ] as const) {
      const sent = view.send('\u200b');
      // What was said of the one before is gone.
      expect(state().sendError).toBeNull();
      await server.last().refuse(refusal(status, code));
      expect(await sent).toBe(false);
      expect(state().sendError).toEqual({
        words: { text, code: null },
        about: 'other',
        answering: null,
      });
      expect(server.last().line).toBe(POST);
    }
  });

  it('an answer in progress here: said, and followed from a read', async () => {
    const sent = view.send('hello');
    await server.last().refuse(refusal(409, 'answering', { conversationId: 1 }));
    expect(await sent).toBe(false);
    expect(state().sendError).toEqual({
      words: { text: c.answeringHere, code: null },
      about: 'here',
      answering: null,
    });
    expect(server.last().line).toBe(READ);
    await server.last().answer(running(5));
    expect(state().following).toBe(5);
  });

  it('an answer in progress in another conversation: said, with that one to open', async () => {
    void view.send('hello');
    await server.last().refuse(refusal(409, 'answering', { conversationId: 7 }));
    expect(state().sendError).toEqual({
      words: { text: c.answeringElsewhere, code: null },
      about: 'other',
      answering: 7,
    });
    expect(server.last().line).toBe(POST);
  });

  it('one deleted while its answer is ending reads 404: said once, with nothing asked again', async () => {
    // What the button above opens.
    server = new FakeServer();
    view = new ConversationController(7, server.deps);
    view.start();
    await server.last().refuse(refusal(404, 'not_found'));
    expect([state().notFound, state().readError]).toEqual([true, null]);
    await settle();
    expect(server.calls).toHaveLength(1);
    expect(server.streams).toHaveLength(0);
  });

  it('one that may have been saved: said with why, and what is stored is read', async () => {
    const cases: [(call: ReturnType<FakeServer['last']>) => Promise<void>, string][] = [
      [(call) => call.refuse(refusal(0, 'network')), c.sendLost],
      [(call) => call.refuse(refusal(500, 'http_500')), c.sendFailed],
      [(call) => call.refuse(refusal(503, 'http_503')), c.sendFailed],
      [(call) => call.refuse(refusal(408, 'http_408')), c.sendFailed],
      [(call) => call.answer(null), c.sendUnread],
    ];
    for (const [ends, text] of cases) {
      void view.send('hello');
      await ends(server.last());
      expect(state().sendError?.words.text).toBe(text);
      expect(server.last().line).toBe(READ);
      // Nothing was saved: it is still said.
      await server.last().answer(conversation());
      expect(state().sendError?.words.text).toBe(text);
    }
  });

  it('a 409 that names no conversation claims none', async () => {
    for (const details of [
      {},
      { conversationId: '7' },
      { conversationId: null },
      { conversationId: -1 },
      { conversationId: 0 },
      { conversationId: 1.5 },
      { conversationId: Number.NaN },
      { conversationId: 2 ** 60 },
    ]) {
      void view.send('hello');
      await server.last().refuse(refusal(409, 'answering', details));
      expect(state().sendError).toMatchObject({
        words: { text: c.answeringSomewhere },
        answering: null,
      });
    }
  });

  it('an answer that ended unseen is read with the next message', async () => {
    void view.read();
    await server.last().answer(running(1));
    await server.stream().fail(true);
    await server.last().answer(running(1));
    void view.send('hello');
    await server.last().answer(posted(3));
    expect(state().conversation?.messages.map((m) => m.id)).toEqual([1, 3]);
    await server.last().answer(running(3, [asked(1), answered(2)]));
    expect(state().conversation?.messages.map((m) => m.id)).toEqual([1, 2, 3]);
  });

  it('the conversation was deleted meanwhile', async () => {
    void view.send('hello');
    await server.last().refuse(refusal(404, 'not_found'));
    expect(state().notFound).toBe(true);
  });
});

describe('what is said goes when it is over', () => {
  const refuse409 = async (id: number) => {
    void view.send('hello');
    await server.last().refuse(refusal(409, 'answering', { conversationId: id }));
  };
  const end = async () => {
    await server.stream().send('end', { messageId: 2 });
    await server.last().answer(conversation([asked(1), answered(2)]));
  };

  it('a refusal for the answer here, and a Stop that failed, go with that answer', async () => {
    await server.last().answer(running(1));
    await refuse409(1);
    await server.last().answer(running(1));
    void view.stop(1);
    await server.last().refuse(refusal(0, 'network'));
    await server.last().answer(running(1));
    expect(state().sendError?.words.text).toBe(c.answeringHere);
    expect(state().stopError?.text).toBe(c.error.network);
    await end();
    expect([state().sendError, state().stopError, line()]).toEqual([null, null, c.answerHere]);
  });

  it('a message that may have been saved, once its answer has come', async () => {
    await server.last().answer(conversation());
    void view.send('hello');
    await server.last().refuse(refusal(0, 'network'));
    await server.last().answer(running(1));
    expect(state().sendError?.words.text).toBe(c.sendLost);
    await end();
    expect(state().sendError).toBeNull();
  });

  it('an answer in the way that was over before it was seen: the person is told so', async () => {
    await server.last().answer(conversation());
    void view.read();
    const early = server.last();
    await refuse409(1);
    // Sent before the refusal: it cannot say that the answer is over.
    await early.answer(conversation());
    expect(state().sendError?.words.text).toBe(c.answeringHere);
    await server.last().answer(conversation([asked(1), answered(2)]));
    expect(state().sendError).toEqual({
      words: { text: c.answeringEnded, code: null },
      about: 'other',
      answering: null,
    });
  });

  it('a refusal for another conversation stays: how that one goes is not known here', async () => {
    await server.last().answer(running(1));
    await refuse409(7);
    await end();
    expect(state().sendError?.answering).toBe(7);
  });

  it('a message refused for itself does not lose the read of an answer that has ended', async () => {
    await server.last().answer(running(1));
    await server.stream().send('end', { messageId: 2 });
    const read = server.last();
    void view.send('\u200b');
    await server.last().refuse(refusal(400, 'invalid'));
    await read.answer(conversation([asked(1), answered(2)]));
    expect([line(), state().sendError?.words.text]).toEqual([c.answerHere, c.sendInvalid]);
  });

  it('an ended answer that could not be read is not said to be on its way', async () => {
    await server.last().answer(running(1));
    await server.stream().send('end', { messageId: 2 });
    await server.last().refuse(refusal(503, 'busy'));
    expect([line(), state().readError?.text]).toEqual([c.progressUnread, c.error.busy]);
  });

  it('is said to be read again while it is, also after a read that failed', async () => {
    await server.last().answer(running(1));
    void view.read();
    await server.last().refuse(refusal(503, 'busy'));
    await server.stream().send('end', { messageId: 2 });
    expect(line()).toBe(c.progressEnded);
    await server.last().refuse(refusal(503, 'busy'));
    expect(line()).toBe(c.progressUnread);
    // Pressed by the person.
    void view.read();
    expect(line()).toBe(c.progressEnded);
    // An earlier read that ends does not say that the later one has.
    const first = server.last();
    void view.read();
    await first.refuse(refusal(503, 'busy'));
    expect(line()).toBe(c.progressEnded);
    await server.last().answer(conversation([asked(1), answered(2)]));
    expect(line()).toBe(c.answerHere);
  });

  it('an answer from the server that is no conversation is said', async () => {
    await server.last().answer(null);
    expect(state().readError?.text).toBe(c.errorUnread);
  });

  it('a conversation found deleted does not come back with a late read', async () => {
    await server.last().answer(conversation());
    void view.read();
    const late = server.last();
    void view.send('hello');
    await server.last().refuse(refusal(404, 'not_found'));
    await late.answer(conversation([asked(1), answered(2)]));
    expect([state().notFound, state().conversation?.messages]).toEqual([true, []]);
  });

  it('nothing is asked, read or said by a stream once the view has gone', async () => {
    await server.last().answer(running(1));
    const stream = server.stream();
    view.dispose();
    server.status = 429;
    await stream.fail(true);
    expect([server.lines(), state().streamError, state().gaveUp]).toEqual([[READ], null, false]);
  });

  it('nor why a stream was refused, when that is known only after leaving', async () => {
    server.status = 429;
    await server.last().answer(running(1));
    const failing = server.stream().fail(true);
    view.dispose();
    await failing;
    expect(state().streamError).toBeNull();
  });
});

describe('stopping (requirement 9)', () => {
  it('names the answer, and shows what was stored for it', async () => {
    await server.last().answer(running(1));
    void view.stop(1);
    expect([server.last().line, server.last().body]).toEqual([CANCEL, { answers: 1 }]);
    expect(line()).toBe(c.progressStopping);
    await server.last().answer({ ok: true });
    // Asked to stop, and still ending.
    await server.last().answer(running(1));
    expect(line()).toBe(c.progressStopping);
    await server.stream().send('end', { messageId: 2 });
    await server.last().answer(conversation([asked(1), answered(2, { ending: 'cancelled' })]));
    expect([state().stopping, inProgress(state())]).toEqual([null, null]);
  });

  it('pressed twice, it is sent once', async () => {
    await server.last().answer(running(1));
    void view.stop(1);
    void view.stop(1);
    expect(server.lines()).toEqual([READ, CANCEL]);
  });

  it('for an answer that a later one has followed, it sends nothing and only reads', async () => {
    await server.last().answer(running(1));
    void view.read();
    await server.last().answer(running(3, [asked(1), answered(2)]));
    void view.stop(1);
    expect(server.lines()).toEqual([READ, READ, READ]);
    expect(state().stopping).toBeNull();
  });

  it('an old Stop’s late end says nothing of the one sent for the next answer', async () => {
    for (const late of ['refused', 'failed'] as const) {
      server = new FakeServer();
      view = new ConversationController(1, server.deps);
      view.start();
      await server.last().answer(running(1));
      void view.stop(1);
      const first = server.last();
      void view.read();
      await server.last().answer(running(3, [asked(1), answered(2)]));
      void view.stop(3);
      if (late === 'refused') await first.answer({ ok: false });
      else await first.refuse(refusal(0, 'network'));
      expect([state().stopping, state().stopError]).toEqual([3, null]);
      void view.stop(3);
      expect(server.lines().filter((l) => l === CANCEL)).toHaveLength(2);
    }
  });

  it('for an answer that has ended, it sends nothing', async () => {
    await server.last().answer(running(1));
    await server.stream().send('end', { messageId: 2 });
    void view.stop(1);
    expect(server.lines()).not.toContain(CANCEL);
  });

  it('that came too late shows the answer that was stored', async () => {
    await server.last().answer(running(1));
    void view.stop(1);
    await server.last().answer({ ok: false });
    expect(server.last().line).toBe(READ);
    await server.last().answer(conversation([asked(1), answered(2)]));
    expect([state().stopping, state().stopError]).toEqual([null, null]);
    expect(state().conversation?.messages[1]).toEqual(answered(2));
  });

  it('that left no message at all shows the question as not answered', async () => {
    await server.last().answer(running(1));
    void view.stop(1);
    await server.last().answer({ ok: true });
    await server.last().answer(conversation([asked(1, { reply: 'none' })]));
    expect(inProgress(state())).toBeNull();
    expect(state().conversation?.messages[0]).toMatchObject({ reply: 'none' });
  });

  it('that failed says so and can be pressed again', async () => {
    await server.last().answer(running(1));
    void view.stop(1);
    await server.last().refuse(refusal(0, 'network'));
    expect(state().stopError?.text).toBe(c.error.network);
    void view.stop(1);
    expect(server.last().line).toBe(CANCEL);
  });
});

describe('the cards of its suggestions', () => {
  it('those that could still be confirmed are read again once one was carried out', async () => {
    const [one, two, over] = [view.card(8), view.card(9), view.card(10)];
    for (const [it, state] of [
      [one, 'pending'],
      [two, 'pending'],
      [over, 'dismissed'],
    ] as const) {
      it.open();
      await server.last().answer(card({ id: it.id, state }));
    }
    const from = server.calls.length;
    void one.decide('confirm');
    await server.last().answer(doorAnswer());
    expect(server.lines().slice(from)).toEqual([
      'POST /chat/proposals/8/confirm',
      'GET /chat/proposals/9',
      'GET /chat/proposals/8',
    ]);
    // Its own card, read after that, does not tell them a second time.
    await server.last().answer(card({ state: 'applied' }));
    expect(server.calls).toHaveLength(from + 3);
  });

  it('and once one is found to have been, by a read: a lost confirm, or one in doubt', async () => {
    const maybe = doorAnswer({ result: 'outcome_unknown', applied: null });
    for (const ends of ['lost', 'in doubt'] as const) {
      const [one, two] = [view.card(8), view.card(9)];
      for (const it of [one, two]) {
        void it.load();
        await server.last().answer(card({ id: it.id }));
      }
      const from = server.calls.length;
      void one.decide('confirm');
      if (ends === 'lost') await server.last().refuse(refusal(0, 'network'));
      else await server.last().answer(maybe);
      if (ends === 'in doubt') {
        await server.last().answer(card({ state: 'applying' }));
        void one.look();
      }
      expect(server.lines().slice(from)).not.toContain('GET /chat/proposals/9');
      await server.last().answer(card({ state: 'applied' }));
      expect(server.last().line).toBe('GET /chat/proposals/9');
      await server.last().answer(card({ id: 9 }));
      // Told once: reading it again tells nobody.
      const told = server.calls.length;
      void one.look();
      await server.last().answer(card({ state: 'applied' }));
      expect(server.calls).toHaveLength(told + 1);
      view = new ConversationController(1, server.deps);
    }
  });

  it('one that was carried out before it was ever read here tells nobody', async () => {
    const [one, two] = [view.card(8), view.card(9)];
    two.open();
    await server.last().answer(card({ id: 9 }));
    one.open();
    await server.last().answer(card({ state: 'applied' }));
    expect(server.last().line).toBe('GET /chat/proposals/8');
  });

  it('there is one for each, read again when the conversation says that it changed', async () => {
    const one = view.card(8);
    expect(view.card(8)).toBe(one);
    one.open();
    await server.last().answer(card());
    const reads = server.calls.length;
    const with8 = (s: 'pending' | 'applied') =>
      conversation([], { proposals: [{ id: 8, state: s }] });
    await server.calls[0]?.answer(with8('pending'));
    expect(server.calls).toHaveLength(reads);
    void view.read();
    await server.last().answer(with8('applied'));
    expect(server.last().line).toBe('GET /chat/proposals/8');
  });
});
