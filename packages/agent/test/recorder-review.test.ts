// Review round 1 of the recorder: the totals of a run still going, the key kept out of the store,
// and a store that cannot get its lock in time (a queue, then one report).
import { EndpointKey, toolCall } from '@agentic-dasher/llm';
import { FakeAdapter, fakeReply } from '@agentic-dasher/llm/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  defineTool,
  type NewRun,
  type NewStep,
  PendingRunEnds,
  type RecorderFailure,
  type RunEnd,
  type RunProgress,
  type RunStore,
  RunStoreBusyError,
  recordRun,
  runAgent,
} from '../src/index.ts';
import { MemoryRunStore } from '../src/testing.ts';
import { agentOptions, callEcho, drive, endpointFor, useFakeClock, withKey } from './helpers.ts';

beforeEach(useFakeClock);
afterEach(() => {
  vi.useRealTimers();
});

const NULL_TOTALS = {
  cost: { source: 'none' },
  'gen_ai.usage.input_tokens': null,
  'gen_ai.usage.cache_read.input_tokens': null,
  'gen_ai.usage.cache_write.input_tokens': null,
  'gen_ai.usage.output_tokens': null,
  'gen_ai.usage.reasoning.output_tokens': null,
};

describe('the totals of a run still going', () => {
  it('are unknown before its first step ends: cost none, usage null, never zero', async () => {
    const store = new MemoryRunStore();
    const recorder = recordRun({ store, profileId: 1, secrets: [] });
    let atStart: unknown = null;
    const fake = new FakeAdapter([{ reply: fakeReply('hi'), delayMs: 1000 }]);
    await drive(
      runAgent(
        agentOptions(endpointFor(fake), {
          onEvent: (event) => {
            recorder.onEvent(event);
            if (event.type === 'run_started') atStart = store.getRun(recorder.runId ?? 0)?.record;
          },
        }),
      ),
    );
    expect(atStart).toMatchObject({ status: 'running', turns: 0, ...NULL_TOTALS });
  });

  it('are what the ended steps add up to: an endpoint with no prices has cost none mid-run', async () => {
    const store = new MemoryRunStore();
    const recorder = recordRun({ store, profileId: 1, secrets: [] });
    let mid: unknown = null;
    const fake = new FakeAdapter([
      { reply: callEcho('c1', 'a') },
      { reply: fakeReply('done'), delayMs: 1000 },
    ]);
    await drive(
      runAgent(
        agentOptions(endpointFor(fake, { prices: null }), {
          onEvent: (event) => {
            recorder.onEvent(event);
            if (event.type === 'tool_call') mid = store.getRun(recorder.runId ?? 0)?.record;
          },
        }),
      ),
    );
    expect(mid).toMatchObject({ status: 'running', turns: 1, cost: { source: 'none' } });
  });
});

describe('the key', () => {
  const SECRET = 'sk-test-RECORDERKEY0123456789abcdef';

  it('is scrubbed from every stored string: a reply, a tool-call argument, a tool result', async () => {
    const store = new MemoryRunStore();
    const key = new EndpointKey(SECRET);
    const recorder = recordRun({ store, profileId: 1, secrets: [key] });
    const fake = new FakeAdapter([
      { reply: fakeReply([toolCall(`id-${SECRET}`, 'echo', JSON.stringify({ text: SECRET }))]) },
      { reply: fakeReply(`your key is ${SECRET}`, { responseId: SECRET }) },
    ]);
    await drive(
      runAgent(agentOptions(withKey(endpointFor(fake), SECRET), { onEvent: recorder.onEvent })),
    );
    const all = JSON.stringify(store.getRun(recorder.runId ?? 0));
    expect(all.length).toBeGreaterThan(1000);
    for (let i = 0; i + 8 <= SECRET.length; i++) {
      expect(all.includes(SECRET.slice(i, i + 8)), SECRET.slice(i, i + 8)).toBe(false);
    }
  });
});

/** A memory store that answers busy for the writes a test names, a given number of times. */
class BusyStore implements RunStore {
  readonly inner = new MemoryRunStore();
  readonly log: string[] = [];
  readonly busy = new Map<string, number>();
  alwaysBusy = false;
  insertRun(run: NewRun): number {
    this.#check('insert_run');
    return this.inner.insertRun(run);
  }
  insertStep(runId: number, step: NewStep, progress: RunProgress): void {
    this.#check(`insert_step:${step.index}`);
    this.inner.insertStep(runId, step, progress);
    this.log.push(`insert_step:${step.index}`);
  }
  endRun(runId: number, end: RunEnd): void {
    this.#check('end_run');
    this.inner.endRun(runId, end);
    this.log.push('end_run');
  }
  release(runId: number): void {
    this.log.push(`release:${runId}`);
  }
  #check(op: string): void {
    const left = this.busy.get(op) ?? 0;
    if (this.alwaysBusy || left > 0) {
      this.busy.set(op, left - 1);
      this.log.push(`busy:${op}`);
      throw new RunStoreBusyError(`the lock was not free for ${op}`);
    }
  }
}

const SCRIPT = () => [
  { reply: callEcho('c1', 'a') },
  { reply: callEcho('c2', 'b') },
  { reply: fakeReply('done') },
];

describe('a store that cannot get its lock in time', () => {
  it('loses nothing: what it could not write is written with a later event, in order', async () => {
    const store = new BusyStore();
    store.busy.set('insert_run', 1);
    store.busy.set('insert_step:1', 2);
    const failures: RecorderFailure[] = [];
    const recorder = recordRun({
      store,
      profileId: 1,
      secrets: [],
      onStoreError: (f) => failures.push(f),
    });
    await drive(
      runAgent(agentOptions(endpointFor(new FakeAdapter(SCRIPT())), { onEvent: recorder.onEvent })),
    );
    expect(failures).toEqual([]);
    expect(store.log.filter((l) => !l.startsWith('busy'))).toEqual([
      'insert_step:0',
      'insert_step:1',
      'insert_step:2',
      'insert_step:3',
      'insert_step:4',
      'end_run',
    ]);
    const stored = store.inner.getRun(recorder.runId ?? 0);
    expect(stored?.record.status).toBe('completed');
    expect(stored?.steps.map((s) => s.index)).toEqual([0, 1, 2, 3, 4]);
  });

  it('retries a busy end every second, and ends the run once the lock is free', async () => {
    const store = new BusyStore();
    store.busy.set('end_run', 5);
    const failures: RecorderFailure[] = [];
    const recorder = recordRun({
      store,
      profileId: 1,
      secrets: [],
      onStoreError: (f) => failures.push(f),
    });
    await drive(
      runAgent(agentOptions(endpointFor(new FakeAdapter(SCRIPT())), { onEvent: recorder.onEvent })),
    );
    expect(store.inner.getRun(1)?.record.status).toBe('running');
    await vi.advanceTimersByTimeAsync(4_999);
    expect(store.log.filter((l) => l === 'busy:end_run')).toHaveLength(5);
    expect(store.inner.getRun(1)?.record.status).toBe('running');
    await vi.advanceTimersByTimeAsync(1);
    expect(store.inner.getRun(1)?.record.status).toBe('completed');
    expect(failures).toEqual([]);
    expect(store.log.some((l) => l.startsWith('release'))).toBe(false);
  });

  it('hands the end to the pending list when it still cannot be written after 30 s', async () => {
    const store = new BusyStore();
    store.busy.set('end_run', 99);
    const failures: RecorderFailure[] = [];
    const pendingEnds = new PendingRunEnds();
    const recorder = recordRun({
      store,
      profileId: 1,
      secrets: [],
      pendingEnds,
      onStoreError: (f) => failures.push(f),
    });
    await drive(
      runAgent(agentOptions(endpointFor(new FakeAdapter(SCRIPT())), { onEvent: recorder.onEvent })),
    );
    await vi.advanceTimersByTimeAsync(29_999);
    expect(failures).toEqual([]);
    expect(pendingEnds.size).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    // One try at the run's end, then 30 retries a second apart.
    expect(store.log.filter((l) => l === 'busy:end_run')).toHaveLength(31);
    // From there the list tries it again on its own every 30 s (fix round on PR 77), one attempt
    // a pass.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(store.log.filter((l) => l === 'busy:end_run')).toHaveLength(33);
    // Not given up (B-1): it waits on the list, and the run is not released.
    expect(failures).toEqual([]);
    expect(pendingEnds.size).toBe(1);
    expect(store.log.some((l) => l.startsWith('release'))).toBe(false);
    expect(store.inner.getRun(1)?.record.status).toBe('running');
    expect(store.inner.getRun(1)?.steps).toHaveLength(5);
    store.busy.set('end_run', 0);
    expect(pendingEnds.writeAll()).toEqual({ written: 1, waiting: 0 });
    expect(store.inner.getRun(1)?.record.status).toBe('completed');
  });

  it('reports once and queues no further step when more than 8 MiB of payload waits; the run is not released', async () => {
    const big = defineTool({
      definition: {
        name: 'big',
        description: 'A page.',
        inputSchema: { type: 'object' },
        strict: false,
      },
      schema: z.object({ n: z.number() }),
      execute: () => 'x'.repeat(800_000),
    });
    const store = new BusyStore();
    const failures: RecorderFailure[] = [];
    const recorder = recordRun({
      store,
      profileId: 1,
      secrets: [],
      onStoreError: (f) => failures.push(f),
    });
    // Twelve tool steps of about 800 KB each: far fewer than 64, more than 8 MiB in all. The
    // arguments differ, so the repeat detector refuses none of them.
    const calls = Array.from({ length: 12 }, (_, i) =>
      toolCall(`p${i}`, 'big', JSON.stringify({ n: i })),
    );
    const fake = new FakeAdapter([{ reply: fakeReply(calls) }, { reply: fakeReply('done') }]);
    let busyFrom = false;
    await drive(
      runAgent(
        agentOptions(endpointFor(fake), {
          tools: [big],
          onEvent: (event) => {
            if (event.type === 'step_started' && event.index === 1) busyFrom = true;
            store.alwaysBusy = busyFrom;
            recorder.onEvent(event);
          },
        }),
      ),
    );
    expect(failures).toEqual([expect.objectContaining({ operation: 'insert_step', runId: 1 })]);
    expect(String(failures[0]?.error)).toMatch(/8 MiB/);
    expect(store.inner.getRun(1)?.steps.map((s) => s.index)).toEqual([0]);
  });

  it('reports once and queues no further step when more than 64 steps wait; the run is not released', async () => {
    const store = new BusyStore();
    const failures: RecorderFailure[] = [];
    const recorder = recordRun({
      store,
      profileId: 1,
      secrets: [],
      onStoreError: (f) => failures.push(f),
    });
    const calls = Array.from({ length: 70 }, (_, i) =>
      toolCall(`c${i}`, 'echo', JSON.stringify({ text: `t${i}` })),
    );
    const fake = new FakeAdapter([{ reply: fakeReply(calls) }, { reply: fakeReply('done') }]);
    let busyFrom = false;
    await drive(
      runAgent(
        agentOptions(endpointFor(fake), {
          onEvent: (event) => {
            // The run row and the first model call are written; then the lock stays taken.
            if (event.type === 'step_started' && event.index === 1) busyFrom = true;
            store.alwaysBusy = busyFrom;
            recorder.onEvent(event);
          },
        }),
      ),
    );
    expect(failures).toEqual([expect.objectContaining({ operation: 'insert_step', runId: 1 })]);
    // Not released (B-1): the run's own end is still to be written.
    expect(store.log.filter((l) => l.startsWith('release'))).toEqual([]);
    // A consistent prefix: the run row and step 0 with its totals.
    expect(store.inner.getRun(1)?.steps.map((s) => s.index)).toEqual([0]);
    expect(store.inner.getRun(1)?.record).toMatchObject({ status: 'running', turns: 1 });
  });

  it('stops the steps at once on a step write error that is not a busy lock', async () => {
    const store = new BusyStore();
    const inner = store.insertStep.bind(store);
    let n = 0;
    store.insertStep = (runId, step, progress) => {
      if (++n === 2) throw new Error('constraint failed');
      inner(runId, step, progress);
    };
    const failures: RecorderFailure[] = [];
    const recorder = recordRun({
      store,
      profileId: 1,
      secrets: [],
      onStoreError: (f) => failures.push(f),
    });
    await drive(
      runAgent(agentOptions(endpointFor(new FakeAdapter(SCRIPT())), { onEvent: recorder.onEvent })),
    );
    expect(failures).toEqual([expect.objectContaining({ operation: 'insert_step' })]);
    expect(store.inner.getRun(1)?.steps.map((s) => s.index)).toEqual([0]);
  });
});
