// Stored-run replay (S§5.16): a run recorded with the fake adapter, stored, read back and run again
// through the harness with no endpoint; then changed, and the replay fails at the step that changed.
import { wireFailure } from '@agentic-dasher/llm';
import { FakeAdapter, fakeReply } from '@agentic-dasher/llm/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  type AgentOptions,
  type AgentResult,
  defineTool,
  recordRun,
  runAgent,
  type StoredRun,
} from '../src/index.ts';
import {
  createReplay,
  eventsModuloTime,
  MemoryRunStore,
  ReplayMismatchError,
  ReplayUnavailableError,
  replayAgent,
} from '../src/testing.ts';
import { agentOptions, budget, callEcho, drive, endpointFor, useFakeClock } from './helpers.ts';

beforeEach(useFakeClock);
afterEach(() => {
  vi.useRealTimers();
});

/** Three tool turns, a retried call, then a forced finish on the turns budget. */
const SCRIPT = () => [
  { reply: callEcho('c1', 'a'), delayMs: 400 },
  { failure: wireFailure('overloaded', { status: 529 }), delayMs: 100 },
  { reply: callEcho('c2', 'b'), delayMs: 300 },
  { reply: callEcho('c3', 'c') },
  { reply: fakeReply('Here is the kettle.') },
];

const options = (patch: Partial<AgentOptions<string>> = {}) =>
  agentOptions(endpointFor(new FakeAdapter(SCRIPT())), {
    budget: budget({ maxTurns: 4 }),
    ...patch,
  });

async function recorded(): Promise<{ result: AgentResult<string>; stored: StoredRun }> {
  const store = new MemoryRunStore();
  const recorder = recordRun({ store, profileId: 1, secrets: [] });
  const result = await drive(runAgent(options({ onEvent: recorder.onEvent })));
  const stored = store.getRun(recorder.runId ?? 0);
  if (stored === null) throw new Error('the run was not stored');
  return { result, stored };
}

/** The endpoints of these runs have no key. */
const NO_KEYS = { secrets: [] };

/** The replay's endpoint has no script: a model call that reaches it fails the test. */
const noEndpoint = () => endpointFor(new FakeAdapter([]));

describe('stored-run replay', () => {
  it('reproduces the run: its events modulo time, its outcome and its totals', async () => {
    const { result, stored } = await recorded();
    expect(result.outcome).toMatchObject({ kind: 'answer', forced: true });
    expect(result.budgetHits).toEqual(['turns']);
    expect(stored.steps.map((s) => s['gen_ai.operation.name'])).toEqual([
      'chat',
      'execute_tool',
      'chat',
      'execute_tool',
      'chat',
      'execute_tool',
      'chat',
    ]);

    for (const tools of ['recorded', 'live'] as const) {
      const replayed = await drive(
        replayAgent(stored, options({ endpoint: noEndpoint() }), { tools, secrets: [] }),
      );
      expect(eventsModuloTime(replayed.events), tools).toEqual(eventsModuloTime(result.events));
      expect(replayed.outcome, tools).toEqual(result.outcome);
      for (const k of ['status', 'turns', 'usage', 'cost', 'budgetHits'] as const) {
        expect(replayed[k], `${tools} ${k}`).toEqual(result[k]);
      }
      expect(replayed.transcript).toEqual(result.transcript);
    }
  });

  it('runs no tool with recorded tools', async () => {
    const { stored } = await recorded();
    const ran: string[] = [];
    const spy = defineTool({
      definition: {
        name: 'echo',
        description: 'Echoes its text.',
        inputSchema: {
          type: 'object',
          properties: { text: { type: 'string' } },
          required: ['text'],
        },
        strict: true,
      },
      schema: z.strictObject({ text: z.string() }),
      execute: ({ text }) => {
        ran.push(text);
        return `echo:${text}`;
      },
    });
    await drive(replayAgent(stored, options({ endpoint: noEndpoint(), tools: [spy] }), NO_KEYS));
    expect(ran).toEqual([]);
  });

  it('fails at step 0 when the prompt version changed', async () => {
    const { stored } = await recorded();
    const error = await drive(
      replayAgent(
        stored,
        options({ endpoint: noEndpoint(), promptVersion: 'chat-2' }),
        NO_KEYS,
      ).catch((e: unknown) => e),
    );
    expect(error).toBeInstanceOf(ReplayMismatchError);
    expect(error).toMatchObject({
      stepIndex: 0,
      path: '$.promptVersion',
      expected: 'chat-1',
      actual: 'chat-2',
    });
  });

  it('fails at step 0 when the prompt text changed, naming the field', async () => {
    const { stored } = await recorded();
    const error = await drive(
      replayAgent(
        stored,
        options({ endpoint: noEndpoint(), system: [{ text: 'You help people shop!' }] }),
        NO_KEYS,
      ).catch((e: unknown) => e),
    );
    expect(error).toMatchObject({ stepIndex: 0, path: '$.request.system[0].text' });
  });

  it('fails at the tool step whose output changed, with live tools', async () => {
    const { stored } = await recorded();
    const shout = defineTool({
      definition: {
        name: 'echo',
        description: 'Echoes its text.',
        inputSchema: {
          type: 'object',
          properties: { text: { type: 'string' } },
          required: ['text'],
        },
        strict: true,
      },
      schema: z.strictObject({ text: z.string() }),
      execute: ({ text }) => (text === 'b' ? 'ECHO:B' : `echo:${text}`),
    });
    const error = await drive(
      replayAgent(stored, options({ endpoint: noEndpoint(), tools: [shout] }), {
        tools: 'live',
        secrets: [],
      }).catch((e: unknown) => e),
    );
    // Step 3 is the second tool call (echo b); step 1 (echo a) still matches.
    expect(error).toMatchObject({
      stepIndex: 3,
      path: '$.content',
      expected: 'echo:b',
      actual: 'ECHO:B',
    });
  });

  it('fails when the run now takes another path: more attempts than recorded', async () => {
    const { stored } = await recorded();
    const error = await drive(
      replayAgent(
        stored,
        options({
          endpoint: noEndpoint(),
          retry: { maxAttempts: 1, baseDelayMs: 1000, maxDelayMs: 10_000 },
        }),
        NO_KEYS,
      ).catch((e: unknown) => e),
    );
    // With one attempt the retried call now fails where the recording retried it.
    expect(error).toMatchObject({ stepIndex: 2, path: '$.attempts[1]' });
  });

  it('refuses a run that cannot be replayed', async () => {
    const { stored } = await recorded();
    const trimmed = {
      ...stored,
      steps: stored.steps.map((s, i) => (i === 2 ? { ...s, payload: null } : s)),
    };
    expect(() => createReplay(trimmed, { secrets: [] })).toThrow(ReplayUnavailableError);
    expect(() => createReplay(trimmed, { secrets: [] })).toThrow(/step 2's payload was trimmed/);
    const truncated = {
      ...stored,
      steps: stored.steps.map((s, i) =>
        i === 1 ? { ...s, payload: { truncated: true, bytes: 9, limit: 8, head: '' } } : s,
      ),
    };
    expect(() => createReplay(truncated, { secrets: [] })).toThrow(
      /step 1's payload was truncated/,
    );
    const running = {
      ...stored,
      record: { ...stored.record, status: 'running' as const, endedAt: null },
    };
    expect(() => createReplay(running, { secrets: [] })).toThrow(/has not ended/);
  });

  it('replays a run whose path depended on time, with the recorded timing', async () => {
    const store = new MemoryRunStore();
    const recorder = recordRun({ store, profileId: 1, secrets: [] });
    // The first call runs into the deadline normal calls work to (10 s less the 2-s final slice):
    // a forced finish on the deadline, and the final call answers.
    const timed = (
      endpoint = endpointFor(
        new FakeAdapter([
          { reply: callEcho('c1', 'a'), delayMs: 9000 },
          { reply: fakeReply('Late answer.') },
        ]),
      ),
    ) => agentOptions(endpoint, { budget: budget({ deadlineMs: 10_000 }) });
    const result = await drive(runAgent({ ...timed(), onEvent: recorder.onEvent }));
    expect(result.budgetHits).toEqual(['deadline']);
    const stored = store.getRun(recorder.runId ?? 0) as StoredRun;

    const replayed = await drive(
      replayAgent(stored, timed(noEndpoint()), { recordedTiming: true, secrets: [] }),
    );
    expect(eventsModuloTime(replayed.events)).toEqual(eventsModuloTime(result.events));
    // Without the timing the timeout comes back at once, before any deadline: another path.
    const error = await drive(
      replayAgent(stored, timed(noEndpoint()), NO_KEYS).catch((e: unknown) => e),
    );
    expect(error).toBeInstanceOf(ReplayMismatchError);
  });
});
