// A machine's clock that is set back during a chat run (P2-S13a). The world's clock and timers are
// the true time; the run, its record and its search read a time of day that a test moves beside it.
// The lines (L1 to L3) are those of the ruling, named where a test holds one.
import { schema } from '@agentic-dasher/db';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type ChatRuns, createChatRuns } from '../../src/chat/run.ts';
import { createSqliteRunStore } from '../../src/runs/index.ts';
import { clockOf } from '../../src/search/model/steps.ts';
import { SEC } from '../search/harness.ts';
import { A, urlOf } from './harness.ts';
import { asks, lastReply, type Step, says, Talk, wordsOf } from './run-harness.ts';

const HOUR = 3_600 * SEC;
const BACKS = [20, 2 * SEC, 60 * SEC, HOUR];
/** How far the time of day is from the true time. */
const day = { offset: 0 };

class Moved extends Talk {
  /** The run service on the moved time of day, with the true time as its monotone source. */
  override process(): ChatRuns {
    const { clock, timers } = this.world;
    const now = () => clock.now() + day.offset;
    const monotonic = () => clock.now() - 7_000_000;
    return createChatRuns({
      db: this.db,
      now,
      timers,
      clock: clockOf(now, timers, monotonic),
      chat: this.store,
      runStore: createSqliteRunStore({ db: this.db, now, timers }),
      search: this.world.build({ now, monotonic }),
      watches: this.watches,
      market: () => this.market,
      endpointFor: () => this.served(),
      log: (record) => this.logs.push(record),
    });
  }
}

let t: Moved;
let id: number;
beforeEach(async () => {
  day.offset = 0;
  t = new Moved();
  id = await t.open();
});
afterEach(() => t.dispose());

const ms = (iso: string | null | undefined) => Date.parse(iso as string);
/** A step that takes `delayMs` of true time. */
const late =
  (step: Step, delayMs = 2 * SEC): Step =>
  async (request) => {
    await t.world.wait({ delayMs });
    return step(request);
  };
const steps = () => t.db.orm.select().from(schema.runStep).all();

describe('a clock set back during a chat run', () => {
  it.each(BACKS)(
    'L1, L2: by %i ms in the model call: the run has its step, end, totals and spend',
    async (back) => {
      t.steps.push(late(says('Hi.')));
      await t.post(id, 'a widget');
      await t.world.advance(1 * SEC);
      day.offset = -back;
      await t.settle();
      expect(wordsOf(await t.read(id))).toBe('Hi.');
      const [run] = t.runRows();
      expect(run).toMatchObject({
        status: 'completed',
        turns: 1,
        inputTokens: 100,
        outputTokens: 20,
      });
      expect(run?.costNanos).toBeGreaterThan(0);
      expect(ms(run?.endedAt) - ms(run?.startedAt)).toBe(2 * SEC);
      expect(steps()).toHaveLength(1);
      expect(ms(steps()[0]?.endedAt) - ms(steps()[0]?.startedAt)).toBe(2 * SEC);
      expect(t.logs).toEqual([]);
    },
  );

  it.each(BACKS)(
    'L1, L2: by %i ms in a search it asked for: both end, and the answer has the search',
    async (back) => {
      t.script('Widget Pro', {
        [urlOf('shop')]: { delayMs: 3 * SEC, read: { title: 'Widget Pro' } },
      });
      t.steps.push(asks([['search_products', { query: 'Widget Pro' }]]), says('Found one.'));
      await t.post(id, 'find a Widget Pro');
      await t.world.advance(1 * SEC);
      expect(t.searchRows()[0]?.status).toBe('running');
      day.offset = -back;
      const from = t.world.clock.ms;
      await t.settle();
      // The search ended at once when its read came back, so the chat waited for nothing more.
      expect(t.world.clock.ms - from).toBeLessThanOrEqual(3 * SEC);
      const [search] = t.searchRows();
      expect(search?.status).toBe('completed');
      expect(ms(search?.endedAt) - ms(search?.createdAt)).toBe(3 * SEC);
      expect(lastReply(await t.read(id)).refs.searchRunIds).toEqual([search?.id]);
      expect(t.runRows()[0]).toMatchObject({ status: 'completed', turns: 2 });
      expect(steps()).toHaveLength(3);
      expect(t.logs).toEqual([]);
      expect(t.world.logs).toEqual([]);
    },
  );

  it.each(BACKS)(
    'L3: by %i ms while the model hangs: the profile is free when it would have been',
    async (back) => {
      const free = async (offset: number) => {
        const talk = await t.open();
        t.steps.push(() => new Promise(() => {}));
        day.offset = 0;
        const from = t.world.clock.ms;
        await t.post(talk, 'a widget');
        await t.world.advance(3 * SEC);
        day.offset = offset;
        await t.settle(A);
        return t.world.clock.ms - from;
      };
      const without = await free(0);
      expect(without).toBeLessThanOrEqual(32 * SEC);
      expect(await free(-back)).toBe(without);
    },
  );
});
