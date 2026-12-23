import { beforeEach, describe, expect, it } from 'vitest';
import { t } from '../strings.ts';
import { FakeServer, refusal, TEN } from './fixtures.ts';
import { ListController, previewText } from './list.ts';

const c = t.chat;
const item = (id: number, preview: string | null = `talk ${id}`) => ({
  id,
  createdAt: TEN,
  preview,
});

let server: FakeServer;
let list: ListController;
const ids = () => list.state().items?.map((i) => i.id);

beforeEach(async () => {
  server = new FakeServer();
  list = new ListController(server.deps);
  void list.load();
  await server.last().answer({ items: [item(3), item(2)], next: 2 });
});

describe('the list of conversations (requirement 13)', () => {
  it('goes on by pages, one request at a time', async () => {
    void list.load(true);
    void list.load(true);
    expect(server.lines()).toEqual(['GET /chat/conversations', 'GET /chat/conversations?before=2']);
    await server.last().answer({ items: [item(1)], next: null });
    expect(ids()).toEqual([3, 2, 1]);
    void list.load(true);
    expect(server.calls).toHaveLength(2);
  });

  it('starts one and gives its id, or says why not', async () => {
    const made = list.create();
    expect([server.last().line, server.last().body]).toEqual(['POST /chat/conversations', {}]);
    await server.last().answer({ conversationId: 4 });
    expect(await made).toBe(4);
    const refused = list.create();
    await server.last().refuse(refusal(503, 'busy'));
    expect(await refused).toBeNull();
    expect([list.state().error?.text, list.state().starting]).toEqual([c.error.busy, false]);
  });

  it('opens the one it started, but not after the person went elsewhere', async () => {
    const opened: number[] = [];
    const open = (id: number) => void opened.push(id);
    void list.start(open);
    await server.last().answer({ conversationId: 4 });
    expect(opened).toEqual([4]);
    void list.start(open);
    list.leave();
    await server.last().answer({ conversationId: 5 });
    expect(opened).toEqual([4]);
    // Back again, it works as before; one that was refused opens nothing.
    void list.start(open);
    await server.last().answer({ conversationId: 6 });
    void list.start(open);
    await server.last().refuse(refusal(503, 'busy'));
    expect(opened).toEqual([4, 6]);
  });

  it('deletes one; one that is gone already is gone', async () => {
    void list.remove(3);
    expect(server.last().line).toBe('DELETE /chat/conversations/3');
    await server.last().answer(null);
    expect(ids()).toEqual([2]);
    void list.remove(2);
    await server.last().refuse(refusal(404, 'not_found'));
    expect([ids(), list.state().error]).toEqual([[], null]);
  });

  it('asks first, and sends nothing on a no', async () => {
    server.yes = false;
    void list.remove(3);
    expect([server.asked, server.calls.length]).toEqual([[c.confirmRemove], 1]);
  });

  it('says that it was deleted, until the next thing is done', async () => {
    void list.remove(3);
    await server.last().answer(null);
    expect(list.state().removed).toBe(true);
    void list.load(true);
    expect(list.state().removed).toBe(false);
  });

  it('does not take one back from a page that was asked for before', async () => {
    for (const more of [false, true]) {
      void list.load(more);
      const page = server.last();
      void list.remove(3);
      await server.last().answer(null);
      await page.answer({ items: [item(3), item(1)], next: 1 });
      expect(ids()).not.toContain(3);
    }
  });

  it('keeps one whose change is being made, and says so', async () => {
    void list.remove(3);
    await server.last().refuse(refusal(409, 'applying'));
    expect([ids(), list.state().error?.text]).toEqual([[3, 2], c.error.applying]);
  });

  it('names one with nothing said, or nothing to see, in words', () => {
    expect(previewText(item(1))).toBe('talk 1');
    expect(previewText(item(1, null))).toBe(c.nothingSaid);
    expect(previewText(item(1, '\u200b'))).toBe(c.nothingVisible);
  });
});
