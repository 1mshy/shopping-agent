// P2-8d-f29: the searches each answer started, in the conversation as it is read: what each looked
// for, whose wording that is, and what became of it, from stored rows on every read.
import { schema } from '@agentic-dasher/db';
import type { ConversationResponse } from '@agentic-dasher/shared';
import { desc, eq } from 'drizzle-orm';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { UNNAMED } from '../../src/chat/slots.ts';
import { storedReads } from '../../src/chat/stored.ts';
import { SEC } from '../search/harness.ts';
import { A, B, urlOf } from './harness.ts';
import { asks, lastReply, says, Talk } from './run-harness.ts';

let t: Talk;
let id: number;
beforeEach(async () => {
  t = new Talk();
  id = await t.open();
});
afterEach(() => {
  vi.restoreAllMocks();
  t.dispose();
});

const search = (query: string) => ['search_products', { query }] as const;
const searchesOf = (view: ConversationResponse) =>
  view.messages.flatMap((m) => (m.author === 'assistant' ? [m.searches] : []));
function start(input: string, profileId = A): number {
  const started = t.search.start({ input, profileId, origin: 'chat' });
  if (!started.ok) throw new Error(started.code);
  return started.searchRunId;
}
/** A question, and an answer whose run started these searches. */
function answer(text: string, searchRunIds: readonly number[], where = id) {
  t.store.appendUser(A, where, text);
  const refs = { searchRunIds, proposalIds: [] };
  t.store.appendAssistant(A, where, { text: 'Done.', runId: null, refs, ending: null });
}
const set = (searchId: number, row: Partial<typeof schema.searchRun.$inferInsert>) =>
  t.db.orm.update(schema.searchRun).set(row).where(eq(schema.searchRun.id, searchId)).run();

it('stand under the answer whose run started them, in the order started, each time it is read', async () => {
  const none = { status: 'completed', foundNone: true };
  const first = await t.ask(
    id,
    'Find me a Widget Pro, and a gift you choose.',
    asks([search('Widget Pro'), search('Hario V60 dripper')]),
    says('Done.'),
  );
  const [one, two] = lastReply(first).refs.searchRunIds;
  const expected = [
    { id: one, query: 'Widget Pro', wording: 'person', ...none },
    { id: two, query: 'Hario V60 dripper', wording: 'assistant', ...none },
  ];
  expect(lastReply(first).searches).toEqual(expected);
  // An answer that searched nothing has none, and the earlier one keeps its own.
  const later = await t.ask(id, 'Is the Hario V60 dripper good?', says('Yes.'));
  // The person has typed the name since: the wording was the assistant's all the same.
  expect(searchesOf(later)).toEqual([expected, []]);
  const third = await t.ask(
    id,
    'Then search it again.',
    asks([search('Hario V60 dripper')]),
    says('Done.'),
  );
  expect(lastReply(third).searches).toMatchObject([
    { query: 'Hario V60 dripper', wording: 'person' },
  ]);
  expect(searchesOf(await t.read(id))).toEqual(searchesOf(third));
});

it('stand there too where the answer ended in a sentence of the app’s', async () => {
  const view = await t.ask(
    id,
    'a Widget Pro',
    asks([search('Widget Pro')]),
    says('It is $5.'),
    says('It is $5.'),
  );
  expect(lastReply(view).ending).toBe('figures');
  expect(lastReply(view).searches).toMatchObject([{ query: 'Widget Pro', wording: 'person' }]);
});

it('say what became of each', async () => {
  t.script('Widget Pro', { [urlOf('shop')]: { read: { title: 'Widget Pro' } } });
  const held = start('Widget Pro');
  await t.world.finish(held);
  const ids = ['a', 'b', 'c', 'd', 'e'].map((name) => start(`Widget ${name}`));
  const [none, failed, cancelled, unread, running] = ids as [
    number,
    number,
    number,
    number,
    number,
  ];
  for (const one of ids) await t.world.finish(one);
  const endedAt = new Date(t.world.clock.ms).toISOString();
  set(failed, { status: 'failed', result: { kind: 'failed', code: 'crashed', detail: 'x' } });
  set(cancelled, { status: 'cancelled', result: { kind: 'not_started' }, endedAt });
  // A result this version cannot read is not said to be empty.
  set(unread, { result: { kind: 'ranked', result: { groups: { exact: [] } } } });
  set(running, { status: 'running', result: null, endedAt: null });
  answer('hi', [held, ...ids]);
  const said = lastReply(await t.read(id)).searches.map((s) => [s.id, s.status, s.foundNone]);
  expect(said).toEqual([
    [held, 'completed', false],
    [none, 'completed', true],
    [failed, 'failed', false],
    [cancelled, 'cancelled', false],
    [unread, 'completed', false],
    [running, 'running', false],
  ]);
});

it('found none only where no listing stands in any part of the result', async () => {
  const one = start('Widget Pro');
  await t.world.finish(one);
  const parts = ['exact', 'substitute', 'used', 'apart'] as const;
  for (const part of parts) {
    const held = (name: string) => (name === part ? [{}] : []);
    const groups = { exact: held('exact'), substitute: held('substitute'), used: held('used') };
    const result = { groups, apart: held('apart') };
    set(one, { result: { kind: 'ranked', result } });
    expect(storedReads(t.db).searches(A, [one]).get(one)?.foundNone, part).toBe(false);
  }
});

it('leave out one that is gone, or another profile’s, and keep its number', async () => {
  const [mine, theirs] = [start('Widget mine'), start('Widget theirs', B)];
  answer('hi', [mine]);
  // The store takes no answer with such a reference: a search can be gone since, or a row be wrong.
  const { chatMessage } = schema;
  const last = t.db.orm.select().from(chatMessage).orderBy(desc(chatMessage.id)).get();
  if (last === undefined) throw new Error('no answer');
  const { id: _, ...copy } = last;
  const refs = { ...(copy.refs as object), searchRunIds: [999, theirs, mine] };
  t.db.orm
    .insert(chatMessage)
    .values({ ...copy, seq: copy.seq + 1, refs })
    .run();
  const view = await t.read(id);
  expect(lastReply(view).refs.searchRunIds).toEqual([999, theirs, mine]);
  expect(lastReply(view).searches.map((s) => s.id)).toEqual([mine]);
  expect(JSON.stringify(view)).not.toContain('Widget theirs');
  const other = start('Widget other');
  expect([...storedReads(t.db).searches(A, [mine, theirs]).keys()]).toEqual([mine]);
  expect([...storedReads(t.db).searches(A, [other]).keys()]).toEqual([other]);
});

it('take one look, however many there are, and read no result', async () => {
  const ids = Array.from({ length: 6 }, (_, i) => start(`Widget ${i}`));
  await t.world.advance(SEC);
  const reads = vi.spyOn(t.search, 'get');
  const looks = vi.spyOn(t.db.orm, 'select');
  const counted = async (where: number) => {
    looks.mockClear();
    await t.read(where);
    return looks.mock.calls.length;
  };
  answer('hi', ids.slice(0, 1));
  const one = await counted(id);
  const many = await t.open();
  for (const searchId of ids) answer('hi', [searchId], many);
  expect(await counted(many)).toBe(one);
  expect(reads).not.toHaveBeenCalled();
});

it('are where a reply points that could not name one, unless the page does not list it', async () => {
  const [one, two] = [start('Acme ZX200'), start('Acme ZX300')];
  const text = `I looked for ${UNNAMED}, and ${UNNAMED}.`;
  const say = (searchRunIds: readonly number[], where: number) => {
    t.store.appendUser(A, where, 'What was it?');
    const refs = { searchRunIds, proposalIds: [] };
    t.store.appendAssistant(A, where, { text, runId: null, refs, ending: null });
  };
  const said = async (where: number) =>
    (await t.read(where)).messages.flatMap((m) =>
      m.author === 'assistant' ? m.segments.map((s) => (s.kind === 'text' ? s.text : s.kind)) : [],
    );
  const as = (words: string) => `I looked for ${words}, and ${words}.`;
  say([], id);
  say([one], id);
  say([], id);
  say([two], id);
  say([], id);
  const several = as('something named among the searches listed on this page');
  expect(await said(id)).toEqual([
    text,
    as(`something named at search #${one}, listed below`),
    as(`something named at search #${one}, listed above`),
    several,
    several,
  ]);
  // What is stored, and so sent to the model, is as it was.
  expect(t.texts(id)).toContain(text);
  expect(JSON.stringify(t.texts(id))).not.toContain('something named');
  // Its words are gone: it may be the one that was meant.
  set(one, { input: null });
  expect(await said(id)).toEqual([text, text, text, text, text]);
});
