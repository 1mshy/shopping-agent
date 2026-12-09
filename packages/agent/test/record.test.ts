// The typed events (S§5.7) and their fold into the shared RunRecord and RunStep (S§4.4).

import { toolCall, wireFailure } from '@agentic-dasher/llm';
import { FakeAdapter, fakeReply } from '@agentic-dasher/llm/testing';
import { RunRecord, RunStep } from '@agentic-dasher/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { foldRun, runAgent, startRun } from '../src/index.ts';
import {
  agentOptions,
  budget,
  callEcho,
  drive,
  endpointFor,
  REPLY_COST,
  T0,
  USER,
  usage,
  useFakeClock,
} from './helpers.ts';

beforeEach(useFakeClock);
afterEach(() => {
  vi.useRealTimers();
});

const ids = { runId: 7, profileId: 1, stepId: (index: number) => 100 + index };

describe('events', () => {
  it('come in order: start, steps (each started then ended), hits, forced finish, end', async () => {
    const fake = new FakeAdapter([
      { reply: callEcho('c1', 'a'), delayMs: 1000 },
      { reply: fakeReply([toolCall('x', 'nope', '{}')]) },
      { reply: fakeReply('done') },
    ]);
    const options = agentOptions(endpointFor(fake), { budget: budget({ maxTurns: 2 }) });
    const result = await drive(runAgent(options));
    expect(
      result.events.map((e) => (e.type === 'step_started' ? `${e.type}:${e.operation}` : e.type)),
    ).toEqual([
      'run_started',
      'step_started:chat',
      'model_call',
      'step_started:execute_tool',
      'tool_call',
      // One turn is left: it is the forced finish's final call (whose tool call is not run).
      'budget_hit',
      'forced_finish',
      'step_started:chat',
      'model_call',
      'run_ended',
    ]);
    const first = result.events[2];
    expect(first?.type === 'model_call' && first).toMatchObject({
      index: 0,
      role: 'chat',
      promptVersion: 'chat-1',
      requestModel: 'fake-model',
      wire: 'chat_completions',
      final: false,
      startedAt: T0,
      endedAt: T0 + 1000,
      reply: { responseId: 'fake-response', finishReasons: ['tool_use'] },
      cost: { source: 'settings', amountNanos: REPLY_COST, currency: 'USD' },
    });
    const ended = result.events.at(-1);
    expect(ended).toMatchObject({
      type: 'run_ended',
      status: 'completed',
      turns: 2,
      budgetHits: ['turns'],
      cost: { source: 'settings', amountNanos: 2 * REPLY_COST, currency: 'USD' },
    });
  });

  it('are passed to onEvent as they happen, the same as in the result', async () => {
    const fake = new FakeAdapter([{ reply: fakeReply('hi') }]);
    const seen: string[] = [];
    const result = await drive(
      runAgent(agentOptions(endpointFor(fake), { onEvent: (e) => seen.push(e.type) })),
    );
    expect(seen).toEqual(result.events.map((e) => e.type));
  });
});

describe('foldRun', () => {
  it('folds a finished run into a RunRecord and RunSteps that parse', async () => {
    const fake = new FakeAdapter([
      { failure: wireFailure('overloaded', { status: 529, requestId: 'req_1' }) },
      { reply: callEcho('c1', 'a', { usage: usage(400, 30, 300, 0, 10) }), delayMs: 250 },
      { reply: fakeReply([toolCall('Bad Name!', 'Not-A-Tool', '{')]) },
      { reply: fakeReply('done') },
    ]);
    const result = await drive(runAgent(agentOptions(endpointFor(fake))));
    const { record, steps } = foldRun(result.events, ids);
    expect(RunRecord.parse(record)).toEqual(record);
    for (const step of steps) expect(RunStep.parse(step)).toEqual(step);
    expect(record).toMatchObject({
      id: 7,
      profileId: 1,
      type: 'chat',
      status: 'completed',
      startedAt: new Date(T0).toISOString(),
      turns: 3,
      budgetHits: [],
      'gen_ai.usage.input_tokens': 600,
      'gen_ai.usage.cache_read.input_tokens': 300,
      'gen_ai.usage.output_tokens': 70,
      'gen_ai.usage.reasoning.output_tokens': 10,
    });
    expect(record.endedAt).not.toBeNull();
    expect(record.cost).toEqual(result.cost);
    expect(steps.map((s) => [s.id, s.index, s['gen_ai.operation.name']])).toEqual([
      [100, 0, 'chat'],
      [101, 1, 'execute_tool'],
      [102, 2, 'chat'],
      [103, 3, 'execute_tool'],
      [104, 4, 'chat'],
    ]);
    const chat = steps[0];
    expect(chat?.['gen_ai.operation.name'] === 'chat' && chat).toMatchObject({
      role: 'chat',
      promptVersion: 'chat-1',
      'gen_ai.request.model': 'fake-model',
      'gen_ai.response.id': 'fake-response',
      'gen_ai.response.finish_reasons': ['tool_use'],
      'gen_ai.usage.input_tokens': 400,
    });
    const tool = steps[3];
    expect(tool?.['gen_ai.operation.name'] === 'execute_tool' && tool).toMatchObject({
      'gen_ai.tool.call.id': 'Bad Name!',
      refusal: { code: 'unknown_tool' },
    });
    // The payload keeps every attempt for the 14 days before it is trimmed.
    expect(chat?.payload).toMatchObject({ attempts: [{ failure: { kind: 'overloaded' } }, {}] });
  });

  it('gives the run the sum of its steps, a reply with no reported usage making a count null', async () => {
    const fake = new FakeAdapter([
      { reply: callEcho('c1', 'a', { usage: usage(400, 30, 300, 0, 10) }) },
      { failure: wireFailure('network') },
      { reply: callEcho('c2', 'b', { usage: usage(null, null, null, null, null) }) },
      { failure: wireFailure('server_error', { status: 500 }) },
      { failure: wireFailure('server_error', { status: 500 }) },
      { failure: wireFailure('server_error', { status: 500 }) },
    ]);
    const result = await drive(runAgent(agentOptions(endpointFor(fake))));
    const { record, steps } = foldRun(result.events, ids);
    const chats = steps.filter((s) => s['gen_ai.operation.name'] === 'chat');
    expect(chats).toHaveLength(3);
    const keys = [
      'gen_ai.usage.input_tokens',
      'gen_ai.usage.cache_read.input_tokens',
      'gen_ai.usage.cache_write.input_tokens',
      'gen_ai.usage.output_tokens',
      'gen_ai.usage.reasoning.output_tokens',
    ] as const;
    // Step 2 replied with nothing reported: its counts are null. Step 3 failed with no usage.
    for (const k of keys) {
      expect(chats.map((s) => s[k])).toEqual([usage(400, 30, 300, 0, 10)[k], null, null]);
    }
    // The run's sum: null wherever a reply did not report, folded while running or ended.
    const running = foldRun(
      result.events.filter((e) => e.type !== 'run_ended'),
      ids,
    ).record;
    for (const k of keys) {
      expect(record[k]).toBeNull();
      expect(running[k]).toBeNull();
      expect(result.usage[k]).toBeNull();
    }

    // A step that failed with no usage adds nothing: the run's sum is the other step's.
    const other = new FakeAdapter([
      { reply: callEcho('c1', 'a', { usage: usage(400, 30, 300, 0, 10) }) },
      ...Array.from({ length: 3 }, () => ({ failure: wireFailure('network') })),
    ]);
    const second = await drive(runAgent(agentOptions(endpointFor(other))));
    const folded = foldRun(second.events, ids).record;
    const stillRunning = foldRun(
      second.events.filter((e) => e.type !== 'run_ended'),
      ids,
    ).record;
    for (const k of keys) {
      expect(second.usage[k]).toBe(usage(400, 30, 300, 0, 10)[k]);
      expect(folded[k]).toBe(second.usage[k]);
      expect(stillRunning[k]).toBe(second.usage[k]);
    }
  });

  it('folds a run still going into a running record', () => {
    const run = startRun({ type: 'fast_search', budget: budget() });
    const { record, steps } = foldRun(run.events, ids);
    expect(RunRecord.parse(record)).toMatchObject({ status: 'running', endedAt: null, turns: 0 });
    expect(steps).toEqual([]);
    run.end('completed');
  });

  it('folds cancelled, budget-hit and unknown-cost runs into records that parse', async () => {
    const controller = new AbortController();
    const cancelled = new FakeAdapter([{ reply: fakeReply('late'), delayMs: 5000 }]);
    const pending = runAgent(agentOptions(endpointFor(cancelled), { signal: controller.signal }));
    await vi.advanceTimersByTimeAsync(10);
    controller.abort();
    const a = await drive(pending);

    const hit = new FakeAdapter([{ reply: callEcho('c1', 'a') }, { reply: fakeReply('x') }]);
    const b = await drive(
      runAgent(agentOptions(endpointFor(hit), { budget: budget({ maxTurns: 1 }) })),
    );

    const free = new FakeAdapter([{ reply: fakeReply('x') }]);
    const c = await drive(runAgent(agentOptions(endpointFor(free, { prices: null }))));

    for (const [result, status, hits] of [
      [a, 'cancelled', []],
      [b, 'completed', ['turns']],
      [c, 'completed', []],
    ] as const) {
      const { record, steps } = foldRun(result.events, ids);
      expect(RunRecord.parse(record)).toMatchObject({ status, budgetHits: hits });
      for (const step of steps) RunStep.parse(step);
    }
    expect(foldRun(c.events, ids).record.cost).toEqual({ source: 'none' });
  });

  it('folds the steps of concurrent single calls in index order', async () => {
    const fake = new FakeAdapter([
      { reply: fakeReply('slow'), delayMs: 300 },
      { reply: fakeReply('quick'), delayMs: 100 },
    ]);
    const run = startRun({ type: 'fast_search', budget: budget({ maxTurns: 2 }) });
    const spec = (promptVersion: string) => ({
      endpoint: endpointFor(fake, { role: 'judge' }),
      promptVersion,
      system: [{ text: 'Judge.' }],
      messages: USER,
      effort: 'low' as const,
      maxOutputTokens: 300,
    });
    await drive(Promise.all([run.call(spec('judge-a')), run.call(spec('judge-b'))]));
    run.end('completed');
    const { record, steps } = foldRun(run.events, ids);
    expect(RunRecord.parse(record).turns).toBe(2);
    expect(steps.map((s) => s['gen_ai.operation.name'] === 'chat' && s.promptVersion)).toEqual([
      'judge-a',
      'judge-b',
    ]);
  });
});
