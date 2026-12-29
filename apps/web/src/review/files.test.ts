import type { ReviewEntry, ReviewFileList } from '@agentic-dasher/shared';
import { describe, expect, it } from 'vitest';
import { refusal } from '../chat/fixtures.ts';
import { ApiFailure } from '../http.ts';
import { FilesController } from './files.ts';
import { FILE, fakeDeps, sheet } from './fixtures.ts';
import { w } from './words.ts';

const entry = (over: Partial<ReviewEntry> = {}): ReviewEntry => {
  const { pairs: _, ...rest } = sheet();
  return { ...rest, ...over };
};
const list = (over: Partial<ReviewFileList> = {}): ReviewFileList => ({
  entries: [entry()],
  damaged: [],
  unreadable: [],
  ...over,
});
const LIST = 'GET /review/files';
const POST = 'POST /review/files';
const lost = () => new ApiFailure(0, 'network', 'The server cannot be reached.', undefined, null);
const chosen = (text: string) => ({ text: async () => text });

async function open(first = list()) {
  const fake = fakeDeps();
  const opened: string[] = [];
  const files = new FilesController(fake.deps, (id) => opened.push(id));
  files.open();
  await fake.server.last().answer(first);
  return { ...fake, files, opened, state: files.state };
}
/** Waits for what reads the chosen file. */
const turn = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('the list', () => {
  it('is read once, and again when asked to', async () => {
    const { files, server, state } = await open();
    files.open();
    expect(server.lines()).toEqual([LIST]);
    expect(state().list?.entries).toHaveLength(1);
    void files.load();
    await server.last().refuse(refusal(500, 'failed'));
    expect(state()).toMatchObject({ error: 'failed', loading: false });
    void files.load();
    await server.last().answer({});
    expect(state().error).toBe(w.unread);
  });
});

describe('bringing a file in', () => {
  it('sends the JSON of the file as it is, and opens it', async () => {
    const { files, server, opened, state } = await open(list({ entries: [] }));
    const file = { kind: 'search_review', products: [{ title: '<b>x</b>' }] };
    void files.bringIn(chosen(JSON.stringify(file, null, 2)), ' l1 ');
    await turn();
    expect(server.last()).toMatchObject({ line: POST, body: { reviewerId: 'l1', file } });
    expect(state().importing).toBe(true);
    await server.last().answer({ created: true, entry: entry() });
    expect([opened, state().importing]).toEqual([[FILE], false]);
  });

  it('is not tried without a file, a handle, or JSON in the file', async () => {
    const { files, server, state } = await open();
    await files.bringIn(null, 'l1');
    expect(state().importSaid?.text).toBe(w.chooseFile);
    for (const handle of ['', 'A Name', 'x@y.example', `a${'b'.repeat(32)}`]) {
      await files.bringIn(chosen('{}'), handle);
      expect(state().importSaid?.text, handle).toBe(w.reviewerForm);
    }
    await files.bringIn(chosen('not json'), 'l1');
    expect(state().importSaid?.text).toBe(w.notJson);
    await files.bringIn({ text: () => Promise.reject(new Error('gone')) }, 'l1');
    expect(state().importSaid?.text).toBe(w.fileUnread);
    expect(server.lines()).toEqual([LIST]);
  });

  it('says why it was turned down, by the queue or by what stands before it', async () => {
    const { files, server, opened, state } = await open();
    for (const [status, code] of [
      [400, 'invalid'],
      [409, 'conflict'],
      [413, 'too_large'],
      [403, 'forbidden'],
    ] as const) {
      void files.bringIn(chosen('{}'), 'l1');
      await turn();
      await server.last().refuse(refusal(status, code));
      expect(state()).toMatchObject({
        importing: false,
        importSaid: { kind: 'error', text: code },
      });
    }
    expect([opened, server.lines().filter((l) => l === LIST)]).toEqual([[], [LIST]]);
  });

  it('reads the list again when it is not known whether it came in', async () => {
    const { files, server, opened, state } = await open(list({ entries: [] }));
    for (const failure of [lost(), refusal(500, 'not_saved')]) {
      void files.bringIn(chosen('{}'), 'l1');
      await turn();
      await server.last().refuse(failure);
      expect(state().importSaid?.text).toBe(w.importUnsure);
      expect(server.last().line).toBe(LIST);
      await server.last().answer(list());
      expect(state().list?.entries).toHaveLength(1);
    }
    expect(opened).toEqual([]);
  });
});

describe('taking a file out', () => {
  it('asks first, deletes one without an answer, and reads the list', async () => {
    const { files, server, state } = await open();
    server.yes = false;
    await files.remove(FILE, 'dev-1');
    expect([server.asked, server.lines()]).toEqual([[w.confirmRemove('dev-1')], [LIST]]);
    server.yes = true;
    void files.remove(FILE, 'dev-1');
    expect(server.last().line).toBe(`DELETE /review/files/${FILE}`);
    await server.last().answer(null);
    expect(server.last().line).toBe(LIST);
    await server.last().answer(list({ entries: [] }));
    expect(state().said).toEqual({ kind: 'ok', text: w.removed });
  });

  it('warns that answers may be in a damaged one, and shows the folder it went to', async () => {
    const { files, server, state } = await open(list({ entries: [], damaged: [FILE] }));
    void files.setAside(FILE);
    expect(server.asked).toEqual([w.confirmSetAside(FILE)]);
    expect(w.confirmSetAside(FILE)).toContain('Answers may be in it');
    await server.last().answer({ setAside: `review/${FILE}.damaged` });
    await server.last().answer(list({ entries: [] }));
    expect(state().said).toEqual({ kind: 'warn', text: w.wasSetAside(`review/${FILE}.damaged`) });
  });

  it('says so when it was turned down or its end is not known', async () => {
    const { files, server, state } = await open();
    void files.remove(FILE, 'dev-1');
    await server.last().refuse(refusal(409, 'conflict'));
    expect(state().said).toEqual({ kind: 'error', text: 'conflict' });
    await server.last().answer(list());
    void files.remove(FILE, 'dev-1');
    await server.last().refuse(lost());
    expect(state().said).toEqual({ kind: 'error', text: w.removeUnsure });
    expect(server.last().line).toBe(LIST);
  });

  it('that turns out damaged when it is deleted still shows its folder', async () => {
    const { files, server, state } = await open();
    void files.remove(FILE, 'dev-1');
    await server.last().answer({ setAside: 'review/x.damaged' });
    expect(state().said?.text).toBe(w.wasSetAside('review/x.damaged'));
  });
});
