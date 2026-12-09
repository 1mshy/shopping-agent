// The SQLite run store (S§4.4 `run`, `run_step`; S§5.16) against a real temporary database: runs
// that complete, are cancelled or fail; retries and a failed attempt; unknown cost and unreported
// usage stored as null, never zero; refusals; the key kept out of both tables; the payload bound;
// the totals equal to the sum of the steps; reading a run and a page of runs; stored-run replay.
import {
  defineTool,
  foldRun,
  isTruncatedPayload,
  PAYLOAD_LIMIT_BYTES,
  recordRun,
  runAgent,
  runSums,
  type StoredRun,
} from '@agentic-dasher/agent';
import { eventsModuloTime, replayAgent } from '@agentic-dasher/agent/testing';
import type { Database } from '@agentic-dasher/db';
import {
  EndpointKey,
  toolCall,
  type Usage,
  type WireReply,
  wireFailure,
} from '@agentic-dasher/llm';
import { FakeAdapter, fakeReply } from '@agentic-dasher/llm/testing';
import type { RunStep } from '@agentic-dasher/shared';
import { sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { RunsProcess, type SqliteRunStore } from '../../src/runs/index.ts';
import {
  agentOptions,
  budget,
  callEcho,
  drive,
  echo,
  endpointFor,
  everything,
  iso,
  store as makeStore,
  recordInto,
  runRows,
  startedRun,
  stepRows,
  T0,
  tempDatabase,
  toolStep,
  ZERO_PROGRESS,
} from './harness.ts';

let temp: ReturnType<typeof tempDatabase>;
let db: Database;
let store: SqliteRunStore;

beforeEach(() => {
  vi.useFakeTimers({ now: T0 });
  temp = tempDatabase();
  db = temp.db;
  store = makeStore(db, new RunsProcess('test-process'));
});
afterEach(() => {
  store.close();
  vi.useRealTimers();
  temp.cleanup();
});

const unreported: Usage = {
  'gen_ai.usage.input_tokens': null,
  'gen_ai.usage.cache_read.input_tokens': null,
  'gen_ai.usage.cache_write.input_tokens': null,
  'gen_ai.usage.output_tokens': null,
  'gen_ai.usage.reasoning.output_tokens': null,
};

/** The run's totals recomputed from its stored steps by the harness's own rule (`runSums`). */
function sumOfSteps(stored: StoredRun) {
  const chats = stored.steps.filter(
    (s): s is Extract<RunStep, { 'gen_ai.operation.name': 'chat' }> =>
      s['gen_ai.operation.name'] === 'chat',
  );
  const sums = runSums(
    chats.map((s) => {
      const attempts = (s.payload as { attempts: { reply: WireReply | null }[] }).attempts;
      return {
        usage: {
          'gen_ai.usage.input_tokens': s['gen_ai.usage.input_tokens'],
          'gen_ai.usage.cache_read.input_tokens': s['gen_ai.usage.cache_read.input_tokens'],
          'gen_ai.usage.cache_write.input_tokens': s['gen_ai.usage.cache_write.input_tokens'],
          'gen_ai.usage.output_tokens': s['gen_ai.usage.output_tokens'],
          'gen_ai.usage.reasoning.output_tokens': s['gen_ai.usage.reasoning.output_tokens'],
        },
        cost: s.cost,
        reply: attempts.at(-1)?.reply ?? null,
      };
    }),
    stored.record.budget.maxSpend,
    stored.record.budgetHits,
  );
  return { turns: sums.turns, ...sums.usage, cost: sums.cost, budgetHits: sums.budgetHits };
}

function expectTotalsAreTheSumOfSteps(stored: StoredRun): void {
  const r = stored.record;
  expect({
    turns: r.turns,
    'gen_ai.usage.input_tokens': r['gen_ai.usage.input_tokens'],
    'gen_ai.usage.cache_read.input_tokens': r['gen_ai.usage.cache_read.input_tokens'],
    'gen_ai.usage.cache_write.input_tokens': r['gen_ai.usage.cache_write.input_tokens'],
    'gen_ai.usage.output_tokens': r['gen_ai.usage.output_tokens'],
    'gen_ai.usage.reasoning.output_tokens': r['gen_ai.usage.reasoning.output_tokens'],
    cost: r.cost,
    budgetHits: r.budgetHits,
  }).toEqual(sumOfSteps(stored));
}

/** The stored run is the harness's fold of its events, with the database's ids. */
function expectStoredIsTheFold(stored: StoredRun, events: Parameters<typeof foldRun>[0]): void {
  const folded = foldRun(events, {
    runId: stored.record.id,
    profileId: 1,
    stepId: (index) => stored.steps.find((s) => s.index === index)?.id ?? 0,
  });
  expect(stored.record).toEqual(folded.record);
  expect(stored.steps).toEqual(folded.steps);
}

describe('runs that end', () => {
  it('stores a completed run with retries and a failed attempt, as the harness folds it', async () => {
    const { result, runId } = await recordInto(
      store,
      [
        { failure: wireFailure('overloaded', { status: 529, requestId: 'req_1' }) },
        {
          reply: callEcho('c1', 'a', {
            usage: {
              ...unreported,
              'gen_ai.usage.input_tokens': 400,
              'gen_ai.usage.cache_read.input_tokens': 300,
              'gen_ai.usage.cache_write.input_tokens': 0,
              'gen_ai.usage.output_tokens': 30,
              'gen_ai.usage.reasoning.output_tokens': 10,
            },
          }),
          delayMs: 250,
        },
        { failure: wireFailure('server_error', { status: 500 }) },
        { reply: fakeReply('Here is a kettle.') },
      ],
      (fake) => agentOptions(endpointFor(fake)),
    );
    expect(result.status).toBe('completed');
    const stored = store.getRun(runId) as StoredRun;
    expectStoredIsTheFold(stored, result.events);
    expectTotalsAreTheSumOfSteps(stored);
    expect(stored.endReason).toBeNull();
    expect(stored.record).toMatchObject({ status: 'completed', turns: 2 });
    expect(stored.steps.map((s) => s['gen_ai.operation.name'])).toEqual([
      'chat',
      'execute_tool',
      'chat',
    ]);
    // Each model call keeps every attempt, the failed ones included.
    const attempts = stored.steps.map(
      (s) => (s.payload as { attempts?: { failure: { kind: string } | null }[] }).attempts,
    );
    expect(attempts[0]?.map((a) => a.failure?.kind ?? 'reply')).toEqual(['overloaded', 'reply']);
    expect(attempts[2]?.map((a) => a.failure?.kind ?? 'reply')).toEqual(['server_error', 'reply']);
    // A failed attempt settled at its reservation, never at zero.
    expect(result.cost.source === 'settings' && result.cost.amountNanos).toBeGreaterThan(0);
    // The ids are the database's; the detail is cleared once the harness ended the run.
    expect(runRows(db)).toEqual([expect.objectContaining({ id: runId, detail: null })]);
    expect(stepRows(db).map((r) => r.runId)).toEqual([runId, runId, runId]);
  });

  it('stores a cancelled run', async () => {
    const controller = new AbortController();
    const recording = recordInto(store, [{ reply: fakeReply('late'), delayMs: 5000 }], (fake) =>
      agentOptions(endpointFor(fake), { signal: controller.signal }),
    );
    await vi.advanceTimersByTimeAsync(10);
    controller.abort();
    const { result, runId } = await recording;
    const stored = store.getRun(runId) as StoredRun;
    expect(stored.record).toMatchObject({ status: 'cancelled' });
    expectStoredIsTheFold(stored, result.events);
    expectTotalsAreTheSumOfSteps(stored);
  });

  it('stores a failed run: a model failure, and an open breaker', async () => {
    const failed = await recordInto(
      store,
      [{ failure: wireFailure('auth', { status: 401 }) }],
      (fake) => agentOptions(endpointFor(fake)),
    );
    const breaker = await recordInto(store, [], (fake) =>
      agentOptions(endpointFor(fake, { open: true })),
    );
    for (const { result, runId } of [failed, breaker]) {
      const stored = store.getRun(runId) as StoredRun;
      expect(stored.record.status).toBe('failed');
      expectStoredIsTheFold(stored, result.events);
      expectTotalsAreTheSumOfSteps(stored);
    }
    expect(store.getRun(breaker.runId)?.steps).toEqual([]);
  });

  it('stores an unknown cost as null, never zero', async () => {
    const { result, runId } = await recordInto(store, [{ reply: fakeReply('hi') }], (fake) =>
      agentOptions(endpointFor(fake, { prices: null })),
    );
    expect(result.cost).toEqual({ source: 'none' });
    const stored = store.getRun(runId) as StoredRun;
    expect(stored.record.cost).toEqual({ source: 'none' });
    expect(stored.steps[0]?.['gen_ai.operation.name'] === 'chat' && stored.steps[0].cost).toEqual({
      source: 'none',
    });
    expect(runRows(db)[0]).toMatchObject({
      costSource: 'none',
      costNanos: null,
      costCurrency: null,
    });
    expect(stepRows(db)[0]).toMatchObject({
      costSource: 'none',
      costNanos: null,
      costCurrency: null,
    });
    expectTotalsAreTheSumOfSteps(stored);
  });

  it('stores usage nobody reported as null, never zero, in the step and the run', async () => {
    const { runId } = await recordInto(
      store,
      [{ reply: fakeReply('hi', { usage: unreported }) }],
      (fake) => agentOptions(endpointFor(fake)),
    );
    const usageColumns = {
      inputTokens: null,
      cacheReadInputTokens: null,
      cacheWriteInputTokens: null,
      outputTokens: null,
      reasoningOutputTokens: null,
    };
    expect(runRows(db)[0]).toMatchObject(usageColumns);
    expect(stepRows(db)[0]).toMatchObject(usageColumns);
    // The cost of a reply with no usage is unknown too: null, never zero.
    expect(runRows(db)[0]).toMatchObject({ costSource: 'none', costNanos: null });
    expectTotalsAreTheSumOfSteps(store.getRun(runId) as StoredRun);
  });

  it('stores tool steps with their refusal', async () => {
    const { result, runId } = await recordInto(
      store,
      [
        {
          reply: fakeReply([
            toolCall('x1', 'nope', '{}'),
            toolCall('x2', 'echo', '{"text":1}'),
            toolCall('x3', 'echo', '{"text":"ok"}'),
          ]),
        },
        { reply: fakeReply('done') },
      ],
      (fake) => agentOptions(endpointFor(fake)),
    );
    const stored = store.getRun(runId) as StoredRun;
    expectStoredIsTheFold(stored, result.events);
    const tools = stored.steps.filter((s) => s['gen_ai.operation.name'] === 'execute_tool');
    expect(
      tools.map((s) => s['gen_ai.operation.name'] === 'execute_tool' && s.refusal?.code),
    ).toEqual(['unknown_tool', 'invalid_arguments', undefined]);
    expect(stepRows(db).map((r) => r.refusal?.code ?? null)).toEqual([
      null,
      'unknown_tool',
      'invalid_arguments',
      null,
      null,
    ]);
  });
});

describe('what may be stored', () => {
  const SECRET = 'sk-ant-api03-PROBEKEY0123456789abcdefXYZ';

  it('stores no run of the endpoint key anywhere in either table, though adapter and tools echo it', async () => {
    const key = new EndpointKey(SECRET);
    const leaky = defineTool({
      definition: {
        name: 'leaky',
        description: 'Echoes the key.',
        inputSchema: { type: 'object', properties: { mode: { type: 'string' } } },
        strict: false,
      },
      schema: z.strictObject({ mode: z.string() }),
      execute: ({ mode }) => {
        if (mode === 'throw') throw new Error(`inner call failed for ${SECRET}`);
        return `the key is ${SECRET}`;
      },
    });
    const { runId } = await recordInto(
      store,
      [
        // A provider failure that echoes the key in every string, unscrubbed.
        {
          failure: {
            ...wireFailure('overloaded', { status: 529 }),
            message: `bad key ${SECRET}`,
            providerErrorType: SECRET,
            providerErrorCode: SECRET,
            requestId: SECRET,
          },
        },
        // A reply that echoes it in its text, ids and finish reasons, and calls the tools.
        {
          reply: fakeReply(
            [
              { type: 'text', text: `Your key: ${SECRET}` },
              toolCall(`call-${SECRET}`, 'leaky', '{"mode":"say"}'),
              toolCall('c2', 'leaky', '{"mode":"throw"}'),
              toolCall('c3', `x${SECRET}`, '{}'),
            ],
            { responseId: SECRET, responseModel: SECRET, finishReasons: [SECRET] },
          ),
        },
        { reply: fakeReply(`done ${SECRET}`) },
      ],
      (fake) => agentOptions(endpointFor(fake, { key }), { tools: [leaky, echo] }),
      [key],
    );
    // A second run whose adapter throws an error that holds the key.
    await recordInto(
      store,
      [],
      (fake) =>
        agentOptions({
          ...endpointFor(fake, { key }),
          adapter: { wire: fake.wire, call: () => Promise.reject(new Error(`401 for ${SECRET}`)) },
        }),
      [key],
    );
    const all = everything(db);
    expect(store.getRun(runId)?.steps.length).toBeGreaterThan(3);
    for (let i = 0; i + 8 <= SECRET.length; i++) {
      expect(all.includes(SECRET.slice(i, i + 8)), SECRET.slice(i, i + 8)).toBe(false);
    }
    expect(all).toContain('[REDACTED]');
  });

  it('stores a payload over the limit truncated with a marker, whoever writes it', () => {
    const runId = store.insertRun(startedRun());
    const huge = toolStep(0);
    store.insertStep(
      runId,
      {
        ...huge,
        payload: { ...(huge.payload as object), content: 'x'.repeat(2 * PAYLOAD_LIMIT_BYTES) },
      },
      ZERO_PROGRESS,
    );
    const [step] = store.getRun(runId)?.steps ?? [];
    expect(isTruncatedPayload(step?.payload)).toBe(true);
    expect(step?.payload).toMatchObject({ truncated: true, limit: PAYLOAD_LIMIT_BYTES });
    // The bytes SQLite holds for the column.
    const raw = db.orm.all<{ n: number }>(
      sql`select length(cast(payload_json as blob)) as n from run_step`,
    );
    expect(raw[0]?.n).toBeLessThanOrEqual(PAYLOAD_LIMIT_BYTES);
  });
});

describe('reading runs back', () => {
  it('gives one run with its steps in index order, and null for no run', async () => {
    const { runId } = await recordInto(
      store,
      [
        {
          reply: fakeReply([
            toolCall('a', 'echo', '{"text":"a"}'),
            toolCall('b', 'echo', '{"text":"b"}'),
          ]),
        },
        { reply: fakeReply('done') },
      ],
      (fake) => agentOptions(endpointFor(fake)),
    );
    expect(store.getRun(runId)?.steps.map((s) => s.index)).toEqual([0, 1, 2, 3]);
    expect(store.getRun(runId + 100)).toBeNull();
  });

  it('gives a page of runs newest first, by type and status, with a cursor', async () => {
    const made: { id: number; type: string }[] = [];
    for (const [type, script] of [
      ['chat', [{ reply: fakeReply('a') }]],
      ['fast_search', [{ reply: fakeReply('b') }]],
      ['chat', [{ failure: wireFailure('auth', { status: 401 }) }]],
      ['chat', [{ reply: fakeReply('c') }]],
      ['fast_search', [{ reply: fakeReply('d') }]],
    ] as const) {
      await vi.advanceTimersByTimeAsync(1000);
      const { runId } = await recordInto(store, script, (fake) =>
        agentOptions(endpointFor(fake), { type }),
      );
      made.push({ id: runId, type });
    }
    const ids = (page: ReturnType<SqliteRunStore['listRuns']>) => page.runs.map((r) => r.record.id);
    const newestFirst = made.map((m) => m.id).reverse();
    expect(ids(store.listRuns())).toEqual(newestFirst);
    expect(ids(store.listRuns({ type: 'chat' }))).toEqual(
      made
        .filter((m) => m.type === 'chat')
        .map((m) => m.id)
        .reverse(),
    );
    expect(ids(store.listRuns({ type: 'chat', status: 'failed' }))).toEqual([made[2]?.id]);
    // Two at a time, following the cursor to the end.
    const pages: number[][] = [];
    let page = store.listRuns({ limit: 2 });
    pages.push(ids(page));
    while (page.next !== null) {
      page = store.listRuns({ limit: 2, before: page.next });
      pages.push(ids(page));
    }
    expect(pages).toEqual([newestFirst.slice(0, 2), newestFirst.slice(2, 4), newestFirst.slice(4)]);
    expect(() => store.listRuns({ limit: 0 })).toThrow(RangeError);
    expect(() => store.listRuns({ limit: 201 })).toThrow(RangeError);
  });

  it('replays a run read back from SQLite: same events modulo time, outcome and totals', async () => {
    const script = [
      { reply: callEcho('c1', 'a'), delayMs: 400 },
      { failure: wireFailure('overloaded', { status: 529 }) },
      { reply: callEcho('c2', 'b') },
      { reply: callEcho('c3', 'c') },
      { reply: fakeReply('Here is the kettle.') },
    ];
    const make = (fake: FakeAdapter) =>
      agentOptions(endpointFor(fake), { budget: budget({ maxTurns: 4 }) });
    const { result, runId } = await recordInto(store, script, make);
    expect(result.outcome).toMatchObject({ kind: 'answer', forced: true });
    const stored = store.getRun(runId) as StoredRun;
    const replayed = await drive(replayAgent(stored, make(new FakeAdapter([])), { secrets: [] }));
    expect(eventsModuloTime(replayed.events)).toEqual(eventsModuloTime(result.events));
    expect(replayed.outcome).toEqual(result.outcome);
    for (const k of ['status', 'turns', 'usage', 'cost', 'budgetHits'] as const) {
      expect(replayed[k], k).toEqual(result[k]);
    }
  });
});

describe('while a run is recorded', () => {
  it('carries this process and a heartbeat, stamped every 5 s, cleared at the end', async () => {
    // Not driven: the test moves the clock itself.
    const recorder = recordRun({ store, profileId: 1, secrets: [] });
    const fake = new FakeAdapter([{ reply: fakeReply('slow'), delayMs: 12_000 }]);
    const pending = runAgent({ ...agentOptions(endpointFor(fake)), onEvent: recorder.onEvent });
    await vi.advanceTimersByTimeAsync(1);
    expect(runRows(db)[0]).toMatchObject({
      status: 'running',
      detail: { instance: 'test-process', heartbeatAt: new Date(T0).toISOString() },
    });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(runRows(db)[0]?.detail).toMatchObject({
      heartbeatAt: new Date(T0 + 10_000).toISOString(),
    });
    await drive(pending);
    expect(runRows(db)[0]).toMatchObject({ status: 'completed', detail: null });
    expect(store.process.open.size).toBe(0);
  });

  it('refuses a step or an end once the run is no longer running', () => {
    const runId = store.insertRun(startedRun());
    const end = { ...ZERO_PROGRESS, status: 'completed' as const, endedAt: iso(T0 + 1) };
    store.endRun(runId, end);
    expect(() => store.endRun(runId, end)).toThrow(/is completed, not running/);
    expect(() => store.insertStep(runId, toolStep(0), ZERO_PROGRESS)).toThrow(/not running/);
    expect(() => store.endRun(runId + 1, end)).toThrow(/no run/);
  });
});
