// P2-8b2a-f1b, L2: a cancel answers `ok: true` exactly when the message saved for that answer is the
// cancelled one, whichever way the two race. Through the real run with a scripted model.
import { openDatabase } from '@agentic-dasher/db';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SENTENCES } from '../../src/chat/sentences.ts';
import { SEC } from '../search/harness.ts';
import { A } from './harness.ts';
import { asks, fails, PRICES, type Step, says, Talk } from './run-harness.ts';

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

const answering = () => t.runs.inProgress(A, id)?.answers ?? 0;
const stop = () => t.runs.cancel(A, id, answering());
const row = () => t.runRows().at(-1);
/** Holds the write lock on another connection until the answer is called. */
function lock(): () => void {
  const other = openDatabase(t.world.tmp.file);
  other.exec('BEGIN IMMEDIATE');
  return () => other.close();
}

it('a reply that arrives after an accepted cancel is not stored, at whichever call', async () => {
  const look = (listing_id: number) => asks([['get_listing', { listing_id }]]);
  for (let at = 0; at < 3; at++) {
    const before = t.texts(id).length;
    let ok: boolean | null = null;
    const late: Step = (request) => {
      ok = stop();
      return says('Late answer.')(request);
    };
    await t.ask(id, 'hi', ...[look(1), look(2)].slice(0, at), late);
    expect(ok).toBe(true);
    expect(t.texts(id).slice(before)).toEqual(['hi', SENTENCES.cancelled]);
    expect(row()).toMatchObject({ status: 'cancelled' });
  }
});

it('a cancel in each microtask after the model answered: ok is what was stored', async () => {
  const seen = new Set<boolean>();
  for (let n = 0; n <= 80; n++) {
    let ok: boolean | null = null;
    const before = t.texts(id).length;
    t.steps.push((request) => {
      const answers = answering();
      let left = n;
      const tick = () => {
        if (left === 0) ok = t.runs.cancel(A, id, answers);
        else {
          left -= 1;
          queueMicrotask(tick);
        }
      };
      queueMicrotask(tick);
      return says('Answer.')(request);
    });
    await t.post(id, 'hi');
    await t.settle();
    const stored = t.texts(id).slice(before + 1);
    expect([ok, stored], `after ${n} microtasks`).toEqual([
      ok,
      [ok === true ? SENTENCES.cancelled : 'Answer.'],
    ]);
    if (ok !== null) seen.add(ok);
    // A run whose finished answer was thrown away says so.
    if (ok === true && row()?.status === 'completed') {
      expect(row()?.detail).toEqual({ reply_left_out: 'cancelled' });
    }
  }
  // Both ways of the race were met.
  expect(seen).toEqual(new Set([true, false]));
});

it('a cancel once the reply is stored is too late, and changes nothing', async () => {
  t.steps.push(says('Answer.'));
  const { run } = await t.post(id, 'hi');
  // In the very tick the reply was stored.
  let ok: boolean | null = null;
  const append = t.store.appendAssistant;
  vi.spyOn(t.store, 'appendAssistant').mockImplementation((...args) => {
    const kept = append(...args);
    queueMicrotask(() => {
      ok = t.runs.cancel(A, id, run.answers);
    });
    return kept;
  });
  await t.settle();
  expect(ok).toBe(false);
  expect(await (await t.cancel(id, run.answers)).json()).toEqual({ ok: false });
  expect(t.texts(id)).toEqual(['hi', 'Answer.']);
  expect(row()).toMatchObject({ status: 'completed', detail: null });
});

it('a reply that waits for a locked database can still be stopped, twice', async () => {
  t.steps.push(says('Answer.'));
  let free = () => {};
  const end = t.runStore.endRun.bind(t.runStore);
  vi.spyOn(t.runStore, 'endRun').mockImplementation((runId, how) => {
    end(runId, how);
    free = lock();
  });
  const { run } = await t.post(id, 'hi');
  await t.world.advance(2 * SEC);
  expect(row()).toMatchObject({ status: 'completed' });
  expect(t.texts(id)).toEqual(['hi']);
  for (let i = 0; i < 2; i++) {
    expect(await (await t.cancel(id, run.answers)).json()).toEqual({ ok: true });
  }
  free();
  await t.settle();
  expect(t.texts(id)).toEqual(['hi', SENTENCES.cancelled]);
  expect(row()).toMatchObject({ detail: { reply_left_out: 'cancelled' } });
  expect(await (await t.cancel(id, run.answers)).json()).toEqual({ ok: false });
});

it('so can the sentence of a run too dear to ask; its row still says why code ended it', async () => {
  const standard = { ...PRICES.standard, inputNanosPerMTok: 5_000_000_000 };
  t.prices = { ...PRICES, standard };
  let free = () => {};
  const append = t.store.appendAssistant;
  vi.spyOn(t.store, 'appendAssistant').mockImplementationOnce((...args) => {
    free = lock();
    return append(...args);
  });
  const { run } = await t.post(id, 'hi');
  await t.world.advance(2 * SEC);
  expect(t.texts(id)).toEqual(['hi']);
  expect(await (await t.cancel(id, run.answers)).json()).toEqual({ ok: true });
  free();
  await t.settle();
  expect(t.requests).toEqual([]);
  expect(t.texts(id)).toEqual(['hi', SENTENCES.cancelled]);
  expect(row()).toMatchObject({ status: 'completed', detail: { stopped: 'too_dear_to_ask' } });
});

it('a cancel wins over the server’s own error as the message is stored', async () => {
  const broken = vi.spyOn(t.store, 'appendAssistant').mockImplementationOnce(() => {
    expect(stop()).toBe(true);
    throw new Error('broken');
  });
  await t.ask(id, 'hi', says('Answer.'));
  expect(broken).toHaveBeenCalledTimes(2);
  expect(t.texts(id)).toEqual(['hi', SENTENCES.cancelled]);
});

it('a cancel after a shutdown began is the person’s, and what is stored says so', async () => {
  t.steps.push(t.hangs);
  await t.post(id, 'hi');
  const stopping = t.runs.stop();
  expect(stop()).toBe(true);
  await stopping;
  expect(t.texts(id)).toEqual(['hi', SENTENCES.cancelled]);
});

it('a cancel naming the previous answer does not end the next one', async () => {
  t.steps.push(says('First.'));
  const first = await t.post(id, 'one');
  await t.settle();
  t.steps.push(async (request) => {
    await t.clock.sleep(5 * SEC, request.signal);
    return says('Second.')(request);
  });
  await t.post(id, 'two');
  expect(await (await t.cancel(id, first.run.answers)).json()).toEqual({ ok: false });
  expect(t.requests.at(-1)?.signal.aborted).toBe(false);
  await t.settle();
  expect(t.texts(id)).toEqual(['one', 'First.', 'two', 'Second.']);
});

it('a cancel between a failed call and its retry stores the cancelled one', async () => {
  t.steps.push(fails('network'), says('Answer.'));
  await t.post(id, 'hi');
  await t.world.advance(500);
  expect(stop()).toBe(true);
  await t.settle();
  expect(t.requests).toHaveLength(1);
  expect(t.texts(id)).toEqual(['hi', SENTENCES.cancelled]);
});
