import type { ConversationResponse } from '@agentic-dasher/shared';
import { beforeEach, describe, expect, it } from 'vitest';
import { ERRORS_BEFORE_GIVING_UP, GIVE_UP_AFTER_MS } from '../search/follow.ts';
import { t } from '../strings.ts';
import { ConversationController, inProgress, stateLine } from './conversation.ts';
import { answered, asked, card, conversation, FakeServer, refusal, settle } from './fixtures.ts';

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
    for (const [status, code] of [
      [400, 'invalid'],
      [503, 'busy'],
    ] as const) {
      const sent = view.send('\u200b');
      await server.last().refuse(refusal(status, code));
      expect(await sent).toBe(false);
      expect(state().sendError).toEqual({
        words: { text: c.error[code], code: null },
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

  it('a connection that broke: it may have been saved, so what is stored is read', async () => {
    void view.send('hello');
    await server.last().refuse(refusal(0, 'network'));
    expect(state().sendError?.words.text).toBe(c.sendLost);
    expect(server.last().line).toBe(READ);
    void view.send('hello');
    await server.last().refuse(refusal(502, 'http_502'));
    expect(state().sendError?.words.text).toBe(c.sendLost);
  });

  it('the conversation was deleted meanwhile', async () => {
    void view.send('hello');
    await server.last().refuse(refusal(404, 'not_found'));
    expect(state().notFound).toBe(true);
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
