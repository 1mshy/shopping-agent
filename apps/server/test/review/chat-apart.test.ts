// The chat has no way to the review queue. Its tools call services in the process, not the HTTP API
// (a request of theirs would have no session, and meet the guard), so what is left to hold is that
// loading the chat never loads the queue: a stand-in for each of its modules says when it is loaded.
import { expect, it, vi } from 'vitest';

const loaded = vi.hoisted(() => [] as string[]);
vi.mock('../../src/review/file.ts', () => ({ here: loaded.push('file') }));
vi.mock('../../src/review/store.ts', () => ({ here: loaded.push('store') }));
vi.mock('../../src/review/routes.ts', () => ({ here: loaded.push('routes') }));

it('loads nothing of the queue with the chat, its tools and its runs', async () => {
  await import('../../src/chat/tools/index.ts');
  await import('../../src/chat/run.ts');
  await import('../../src/chat/store.ts');
  await import('../../src/chat/routes.ts');
  await import('../../src/chat/conversation-routes.ts');
  expect(loaded).toEqual([]);
  // The stand-ins do tell.
  await import('../../src/review/store.ts');
  expect(loaded).toEqual(['store']);
});
