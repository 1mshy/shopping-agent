// P2-W4d: the chat stops the search it waits for when the server stops, when its own time runs out
// and when the person stops the answer. None of them is a person's cancel of that search, so its time
// is stored with the search's end and never before it. The real chat run and search services.
import { sql } from 'drizzle-orm';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { SEC } from '../search/harness.ts';
import { asks, Talk } from './run-harness.ts';

let t: Talk;
beforeEach(() => {
  t = new Talk();
  // Each time a search that has not ended is given the time of a cancel.
  t.world.exec('CREATE TEMP TABLE early (at TEXT)');
  t.world.exec(`CREATE TEMP TRIGGER early AFTER UPDATE OF cancel_requested_at ON search_run
    WHEN NEW.cancel_requested_at IS NOT NULL AND NEW.ended_at IS NULL
    BEGIN INSERT INTO early VALUES (NEW.cancel_requested_at); END`);
  t.script('Widget Pro', {
    'https://slow.example.ca/products/widget-pro': { hang: true, fail: 'no_price' },
  });
});
afterEach(() => t.dispose());

/** An answer that waits for its search, asked for after two calls of `ms` each; the conversation. */
async function searching(ms = 0): Promise<number> {
  const calls = [
    ['get_listing', { listing_id: 1 }],
    ['search_products', { query: 'Widget Pro' }],
  ] as const;
  for (const call of calls) {
    t.steps.push(async (request) => {
      await t.clock.sleep(ms, request.signal);
      return asks([call])(request);
    });
  }
  const id = await t.open();
  await t.post(id, 'find me a Widget Pro');
  await t.world.advance(2 * ms + 2 * SEC);
  expect(t.searchRows()).toMatchObject([{ status: 'running', cancelRequestedAt: null }]);
  return id;
}

const early = () => t.db.orm.all<{ at: string }>(sql`select at from early`);

/** Cancelled, with its time, which was not stored before the end. */
function endedWithItsTime(): void {
  expect(t.searchRows()).toMatchObject([
    { status: 'cancelled', cancelRequestedAt: expect.any(String), endedAt: expect.any(String) },
  ]);
  expect(early()).toEqual([]);
}

it('a shutdown, in the order of index.ts: the chat’s runs first, then the searches', async () => {
  await searching();
  const stopping = t.runs.stop().then(() => t.search.stop());
  await t.world.advance(5 * SEC);
  await stopping;
  endedWithItsTime();
});

it('the person stops the answer', async () => {
  await t.cancel(await searching());
  await t.settle();
  endedWithItsTime();
});

it('the time of the answer runs out', async () => {
  // Of its 75 s for tools too few are left for the search's own 40 s.
  await searching(25 * SEC);
  await t.settle();
  endedWithItsTime();
});

it('but a person’s cancel of that very search is stored before it', async () => {
  await searching();
  const [row] = t.searchRows();
  t.search.cancel(row?.id ?? 0, { askedByPerson: true });
  expect(early()).toEqual([{ at: t.world.clock.iso }]);
});
