// Run records written as the run happens (S§4.4, S§5.16): the recorder as the harness's onEvent,
// the in-memory store, a failing store, steps that end out of order, and the payload bound.
import { toolCall, wireFailure } from '@agentic-dasher/llm';
import { FakeAdapter, fakeReply } from '@agentic-dasher/llm/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  boundPayload,
  defineTool,
  foldRun,
  isTruncatedPayload,
  type NewRun,
  type NewStep,
  PAYLOAD_LIMIT_BYTES,
  type RecorderFailure,
  type RunEnd,
  type RunProgress,
  type RunStore,
  recordRun,
  runAgent,
} from '../src/index.ts';
import { MemoryRunStore } from '../src/testing.ts';
import {
  agentOptions,
  budget,
  callEcho,
  drive,
  echo,
  endpointFor,
  REPLY_COST,
  useFakeClock,
} from './helpers.ts';

beforeEach(useFakeClock);
afterEach(() => {
  vi.useRealTimers();
});

/** A memory store that logs each write, and can be told to fail one. */
class LoggingStore implements RunStore {
  readonly inner = new MemoryRunStore();
  readonly log: string[] = [];
  failOn: string | null = null;
  insertRun(run: NewRun): number {
    this.#maybeFail('insert_run');
    const id = this.inner.insertRun(run);
    this.log.push('insert_run');
    return id;
  }
  insertStep(runId: number, step: NewStep, progress: RunProgress): void {
    this.#maybeFail(`insert_step:${step.index}`);
    this.inner.insertStep(runId, step, progress);
    this.log.push(`insert_step:${step.index}`);
  }
  endRun(runId: number, end: RunEnd): void {
    this.#maybeFail('end_run');
    this.inner.endRun(runId, end);
    this.log.push(`end_run:${end.status}`);
  }
  release(runId: number): void {
    this.log.push(`release:${runId}`);
  }
  #maybeFail(op: string): void {
    if (this.failOn === op) throw new Error(`disk full at ${op}`);
  }
}

const SCRIPT = () => [
  { reply: callEcho('c1', 'a') },
  { failure: wireFailure('overloaded', { status: 529 }) },
  { reply: callEcho('c2', 'b') },
  { reply: fakeReply('done') },
];

describe('the recorder', () => {
  it('writes the run as it starts, each step as it ends and the totals at the end', async () => {
    const store = new LoggingStore();
    const recorder = recordRun({ store, profileId: 1, secrets: [] });
    const snapshots: unknown[] = [];
    const result = await drive(
      runAgent(
        agentOptions(endpointFor(new FakeAdapter(SCRIPT())), {
          onEvent: (event) => {
            recorder.onEvent(event);
            // What the store holds right after each step ends: that step and the totals so far.
            if (event.type === 'model_call' || event.type === 'tool_call') {
              const run = store.inner.getRun(recorder.runId ?? 0);
              snapshots.push({
                status: run?.record.status,
                steps: run?.steps.length,
                turns: run?.record.turns,
              });
            }
          },
        }),
      ),
    );
    expect(store.log).toEqual([
      'insert_run',
      'insert_step:0',
      'insert_step:1',
      'insert_step:2',
      'insert_step:3',
      'insert_step:4',
      'end_run:completed',
    ]);
    expect(snapshots).toEqual([
      { status: 'running', steps: 1, turns: 1 },
      { status: 'running', steps: 2, turns: 1 },
      { status: 'running', steps: 3, turns: 2 },
      { status: 'running', steps: 4, turns: 2 },
      { status: 'running', steps: 5, turns: 3 },
    ]);
    expect(recorder.failure).toBeNull();

    // What is stored is the harness's own fold, with the store's ids.
    const stored = store.inner.getRun(recorder.runId ?? 0);
    const folded = foldRun(result.events, {
      runId: stored?.record.id ?? 0,
      profileId: 1,
      stepId: (index) => stored?.steps.find((s) => s.index === index)?.id ?? 0,
    });
    expect(stored?.record).toEqual(folded.record);
    expect(stored?.steps).toEqual(folded.steps);
    expect(stored?.endReason).toBeNull();
    expect(stored?.record.cost).toEqual(result.cost);
    // The failed attempt settled at its full reservation, never zero.
    expect(result.cost.source !== 'none' && result.cost.amountNanos).toBeGreaterThan(
      3 * REPLY_COST,
    );
  });

  it('keeps the totals of a running run equal to its stored steps, budget hits included', async () => {
    const store = new MemoryRunStore();
    const recorder = recordRun({ store, profileId: 1, secrets: [] });
    const fake = new FakeAdapter([{ reply: callEcho('c1', 'a') }, { reply: fakeReply('final') }]);
    const result = await drive(
      runAgent(
        agentOptions(endpointFor(fake), {
          budget: budget({ maxTurns: 2 }),
          onEvent: recorder.onEvent,
        }),
      ),
    );
    const stored = store.getRun(recorder.runId ?? 0);
    expect(stored?.record).toMatchObject({ status: 'completed', turns: 2, budgetHits: ['turns'] });
    expect(result.outcome.kind).toBe('answer');
  });

  it('never throws into the run: a failing store is reported once and the run goes on', async () => {
    const plain = await drive(runAgent(agentOptions(endpointFor(new FakeAdapter(SCRIPT())))));

    const store = new LoggingStore();
    store.failOn = 'insert_step:2';
    const failures: RecorderFailure[] = [];
    const recorder = recordRun({
      store,
      profileId: 1,
      secrets: [],
      onStoreError: (failure) => {
        failures.push(failure);
        throw new Error('a reporter that throws');
      },
    });
    const result = await drive(
      runAgent(agentOptions(endpointFor(new FakeAdapter(SCRIPT())), { onEvent: recorder.onEvent })),
    );
    // The run is the run it would have been without a store.
    expect(result.status).toBe(plain.status);
    expect(result.outcome).toEqual(plain.outcome);
    expect(result.cost).toEqual(plain.cost);
    // Reported once; no step was written after the failure, and the run's own row was still
    // ended (B-1: giving up on steps never gives up on the run row).
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({ operation: 'insert_step', runId: recorder.runId });
    expect(String(failures[0]?.error)).toMatch(/disk full/);
    expect(recorder.failure).toEqual(failures[0]);
    expect(store.log).toEqual([
      'insert_run',
      'insert_step:0',
      'insert_step:1',
      'end_run:completed',
    ]);
    // The steps stored are a consistent prefix; the row has the run's real end and totals, and
    // says how many steps were not stored and why.
    const stored = store.inner.getRun(1);
    expect(stored?.record).toMatchObject({ status: 'completed', turns: 3, cost: result.cost });
    expect(stored?.steps.map((s) => s.index)).toEqual([0, 1]);
    expect(stored?.stepsNotRecorded).toEqual({ count: 3, error: 'Error' });
  });

  it('reports a store that cannot even start the run, and writes nothing', async () => {
    const store = new LoggingStore();
    store.failOn = 'insert_run';
    const failures: RecorderFailure[] = [];
    const recorder = recordRun({
      store,
      profileId: 1,
      secrets: [],
      onStoreError: (f) => failures.push(f),
    });
    const result = await drive(
      runAgent(
        agentOptions(endpointFor(new FakeAdapter([{ reply: fakeReply('hi') }])), {
          onEvent: recorder.onEvent,
        }),
      ),
    );
    expect(result.outcome.kind).toBe('answer');
    // The run row is tried again at the run's end (B-1); it fails again, and that is reported.
    expect(failures).toEqual([
      expect.objectContaining({ operation: 'insert_run', runId: null }),
      expect.objectContaining({ operation: 'end_run', runId: null }),
    ]);
    expect(store.log).toEqual([]);
    expect(recorder.runId).toBeNull();
  });

  it('writes steps in the order they end and reads them back in index order', async () => {
    const slow = defineTool({
      definition: {
        name: 'slow',
        description: 'Waits, then answers.',
        inputSchema: { type: 'object', properties: { ms: { type: 'number' } } },
        strict: false,
      },
      schema: z.strictObject({ ms: z.number() }),
      execute: ({ ms }) =>
        new Promise<string>((resolve) => setTimeout(() => resolve(`waited ${ms}`), ms)),
    });
    const fake = new FakeAdapter([
      {
        reply: fakeReply([
          toolCall('a', 'slow', JSON.stringify({ ms: 300 })),
          toolCall('b', 'slow', JSON.stringify({ ms: 100 })),
        ]),
      },
      { reply: fakeReply('done') },
    ]);
    const store = new LoggingStore();
    const recorder = recordRun({ store, profileId: 1, secrets: [] });
    await drive(
      runAgent(agentOptions(endpointFor(fake), { tools: [slow], onEvent: recorder.onEvent })),
    );
    // Step 2 (100 ms) ended before step 1 (300 ms): written in that order.
    expect(store.log).toEqual([
      'insert_run',
      'insert_step:0',
      'insert_step:2',
      'insert_step:1',
      'insert_step:3',
      'end_run:completed',
    ]);
    const stored = store.inner.getRun(recorder.runId ?? 0);
    expect(stored?.steps.map((s) => s.index)).toEqual([0, 1, 2, 3]);
    expect(stored?.steps.map((s) => s.payload)).toMatchObject([
      {},
      { content: 'waited 300' },
      { content: 'waited 100' },
      {},
    ]);
  });

  it('records one run: a second run_started is a reported misuse', async () => {
    const store = new MemoryRunStore();
    const failures: RecorderFailure[] = [];
    const recorder = recordRun({
      store,
      profileId: 1,
      secrets: [],
      onStoreError: (f) => failures.push(f),
    });
    for (let i = 0; i < 2; i++) {
      const fake = new FakeAdapter([{ reply: fakeReply('hi') }]);
      await drive(runAgent(agentOptions(endpointFor(fake), { onEvent: recorder.onEvent })));
    }
    // The first run was whole; the second wrote nothing (the recorder had ended).
    expect(store.listRuns().runs).toHaveLength(1);
    expect(failures).toEqual([]);
  });
});

describe('the payload bound', () => {
  it('stores a payload over the limit truncated with a marker, within the limit', async () => {
    const big = defineTool({
      definition: {
        name: 'big',
        description: 'A large page.',
        inputSchema: { type: 'object' },
        strict: false,
      },
      schema: z.object({}),
      execute: () => `"page" ${'é<\\'.repeat(5000)}`,
    });
    const fake = new FakeAdapter([
      { reply: fakeReply([toolCall('p', 'big', '{}')]) },
      { reply: fakeReply('done') },
    ]);
    const store = new MemoryRunStore();
    const recorder = recordRun({ store, profileId: 1, secrets: [], payloadLimitBytes: 4096 });
    await drive(
      runAgent(agentOptions(endpointFor(fake), { tools: [big, echo], onEvent: recorder.onEvent })),
    );
    const steps = store.getRun(recorder.runId ?? 0)?.steps ?? [];
    expect(steps).toHaveLength(3);
    for (const step of steps) {
      expect(Buffer.byteLength(JSON.stringify(step.payload), 'utf8')).toBeLessThanOrEqual(4096);
    }
    // The tool step and the model call that carried its result are cut; the first call is whole.
    expect(steps.map((s) => isTruncatedPayload(s.payload))).toEqual([false, true, true]);
    const tool = steps[1]?.payload;
    expect(isTruncatedPayload(tool) && tool).toMatchObject({ truncated: true, limit: 4096 });
    expect(isTruncatedPayload(tool) && tool.bytes).toBeGreaterThan(15_000);
    expect(isTruncatedPayload(tool) && tool.head.startsWith('{"name":"big"')).toBe(true);
    // The step's columns are whole.
    expect(steps[1]).toMatchObject({ 'gen_ai.tool.name': 'big', 'gen_ai.tool.call.id': 'p' });
  });

  it('leaves a payload within the limit as it is, and is idempotent', () => {
    const small = { request: { a: 'x'.repeat(100) }, attempts: [] };
    expect(boundPayload(small)).toBe(small);
    expect(boundPayload(null)).toBeNull();
    for (const filler of ['a', '"', '\u0001', '€', '😀']) {
      const payload = { text: filler.repeat(5000) };
      const once = boundPayload(payload, 2048);
      expect(isTruncatedPayload(once), filler).toBe(true);
      expect(Buffer.byteLength(JSON.stringify(once), 'utf8'), filler).toBeLessThanOrEqual(2048);
      expect(boundPayload(once, 2048)).toBe(once);
      expect(JSON.stringify(once)).not.toMatch(/�/);
    }
    expect(PAYLOAD_LIMIT_BYTES).toBe(1_048_576);
    expect(() => boundPayload(small, 10)).toThrow(RangeError);
  });
});
