// Review round 1 of stored-run replay: every request field, the run type and the four budgets are
// compared; a run with several wires; interrupted and gapped runs are unavailable; the key is
// scrubbed before comparing and from every message.
import { EndpointKey } from '@agentic-dasher/llm';
import { FakeAdapter, fakeReply } from '@agentic-dasher/llm/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type AgentOptions,
  type CallSpec,
  type RunEndpoint,
  recordRun,
  runAgent,
  type StoredRun,
  startRun,
} from '../src/index.ts';
import {
  createReplay,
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

const SCRIPT = () => [
  { reply: callEcho('c1', 'a') },
  { reply: callEcho('c2', 'b') },
  { reply: fakeReply('Here is the kettle.') },
];
const options = (patch: Partial<AgentOptions<string>> = {}) =>
  agentOptions(endpointFor(new FakeAdapter(SCRIPT())), patch);
const noEndpoint = () => endpointFor(new FakeAdapter([]));

async function recorded(
  patch: Partial<AgentOptions<string>> = {},
  secrets: EndpointKey[] = [],
): Promise<StoredRun> {
  const store = new MemoryRunStore();
  const recorder = recordRun({ store, profileId: 1, secrets });
  await drive(runAgent(options({ ...patch, onEvent: recorder.onEvent })));
  return store.getRun(recorder.runId ?? 0) as StoredRun;
}

const failure = (p: Promise<unknown>) => drive(p.then(() => null).catch((e: unknown) => e));

describe('what replay compares', () => {
  it('the run type and each of the four budgets', async () => {
    const stored = await recorded();
    const cases: [Partial<AgentOptions<string>>, string][] = [
      [{ type: 'deep_job' }, '$.run.type'],
      [{ budget: budget({ maxTurns: 9 }) }, '$.run.budget.maxTurns'],
      [{ budget: budget({ deadlineMs: 61_000 }) }, '$.run.budget.deadlineMs'],
      [{ budget: budget({ maxInputTokens: 999_999 }) }, '$.run.budget.maxInputTokens'],
      [
        { budget: budget({ maxSpend: { amountNanos: 999_999_999, currency: 'USD' } }) },
        '$.run.budget.maxSpend.amountNanos',
      ],
    ];
    for (const [patch, path] of cases) {
      const error = await failure(
        replayAgent(stored, options({ endpoint: noEndpoint(), ...patch }), { secrets: [] }),
      );
      expect(error, path).toBeInstanceOf(ReplayMismatchError);
      expect(error, path).toMatchObject({ stepIndex: null, path });
    }
  });

  it('every field of a request, each on its own', async () => {
    const base = (endpoint: RunEndpoint): CallSpec => ({
      endpoint,
      promptVersion: 'judge-1',
      system: [{ text: 'Judge.' }],
      messages: [{ role: 'user', content: [{ type: 'text', text: 'A kettle?' }] }],
      tools: [],
      toolChoice: { type: 'auto' },
      output: null,
      effort: 'low',
      maxOutputTokens: 300,
      cachePrefix: false,
    });
    const store = new MemoryRunStore();
    const recorder = recordRun({ store, profileId: 1, secrets: [] });
    const run = startRun({ type: 'fast_search', budget: budget(), onEvent: recorder.onEvent });
    await drive(run.call(base(endpointFor(new FakeAdapter([{ reply: fakeReply('yes') }])))));
    run.end('completed');
    const stored = store.getRun(recorder.runId ?? 0) as StoredRun;

    const cases: [Partial<CallSpec>, string][] = [
      [{ system: [{ text: 'Judge!' }] }, '$.request.system[0].text'],
      [
        { messages: [{ role: 'user', content: [{ type: 'text', text: 'A pot?' }] }] },
        '$.request.messages[0].content[0].text',
      ],
      [
        {
          tools: [
            { name: 'look', description: 'Looks.', inputSchema: { type: 'object' }, strict: false },
          ],
        },
        '$.request.tools[0]',
      ],
      [{ toolChoice: { type: 'none' } }, '$.request.toolChoice.type'],
      [
        { output: { rung: 'json_object', name: 'verdict', schema: { type: 'object' } } },
        '$.request.output',
      ],
      [{ effort: 'high' }, '$.request.effort'],
      [{ maxOutputTokens: 301 }, '$.request.maxOutputTokens'],
      [{ cachePrefix: true }, '$.request.cachePrefix'],
    ];
    for (const [patch, path] of cases) {
      const replay = createReplay(stored, { secrets: [] });
      const again = startRun({ type: 'fast_search', budget: budget(), onEvent: replay.onEvent });
      await drive(
        again.call({ ...base(replay.endpoint(endpointFor(new FakeAdapter([])))), ...patch }),
      );
      const totals = again.end('completed');
      let error: unknown = null;
      try {
        replay.check(totals);
      } catch (e) {
        error = e;
      }
      expect(error, path).toBeInstanceOf(ReplayMismatchError);
      expect(error, path).toMatchObject({ stepIndex: 0, path });
    }
  });

  it('each step against its own wire, in a run that calls two endpoints', async () => {
    const planner: RunEndpoint = {
      ...endpointFor(new FakeAdapter([{ reply: fakeReply('plan') }], 'chat_completions')),
      role: 'planner',
    };
    const judge: RunEndpoint = {
      ...endpointFor(new FakeAdapter([{ reply: fakeReply('yes') }], 'anthropic_messages')),
      role: 'judge',
    };
    const spec = (endpoint: RunEndpoint, promptVersion: string): CallSpec => ({
      endpoint,
      promptVersion,
      system: [{ text: promptVersion }],
      messages: [{ role: 'user', content: [{ type: 'text', text: 'A kettle.' }] }],
      effort: 'low',
      maxOutputTokens: 100,
    });
    const store = new MemoryRunStore();
    const recorder = recordRun({ store, profileId: 1, secrets: [] });
    const run = startRun({ type: 'fast_search', budget: budget(), onEvent: recorder.onEvent });
    await drive(run.call(spec(planner, 'plan-1')));
    await drive(run.call(spec(judge, 'judge-1')));
    run.end('completed');
    const stored = store.getRun(recorder.runId ?? 0) as StoredRun;

    const replay = createReplay(stored, { secrets: [] });
    const again = startRun({ type: 'fast_search', budget: budget(), onEvent: replay.onEvent });
    await drive(again.call(spec(replay.endpoint(planner), 'plan-1')));
    await drive(again.call(spec(replay.endpoint(judge), 'judge-1')));
    expect(() => replay.check(again.end('completed'))).not.toThrow();
  });
});

describe('a run replay cannot use', () => {
  it('is refused before anything is replayed: interrupted, or with a step missing', async () => {
    const stored = await recorded();
    const interrupted: StoredRun = {
      record: { ...stored.record, status: 'failed' },
      steps: stored.steps.slice(0, 2),
      endReason: 'interrupted: the process recording it stopped before the run ended',
    };
    const events: string[] = [];
    const error = await failure(
      replayAgent(
        interrupted,
        options({ endpoint: noEndpoint(), onEvent: (e) => events.push(e.type) }),
        { secrets: [] },
      ),
    );
    expect(error).toBeInstanceOf(ReplayUnavailableError);
    expect(String(error)).toMatch(/interrupted: the process recording it stopped/);
    expect(events).toEqual([]);
    expect(() =>
      createReplay(
        { ...stored, steps: stored.steps.filter((s) => s.index !== 1) },
        { secrets: [] },
      ),
    ).toThrow(/step 1 is missing/);
  });
});

describe('the key', () => {
  const SECRET = 'sk-test-REPLAYKEY0123456789abcdefgh';
  const key = new EndpointKey(SECRET);
  const said = (text: string) => [
    { role: 'user' as const, content: [{ type: 'text' as const, text }] },
  ];

  it('in the input: an unchanged run replays, its stored request scrubbed the same way', async () => {
    const stored = await recorded({ messages: said(`my key is ${SECRET}`) }, [key]);
    expect(JSON.stringify(stored).includes(SECRET.slice(8, 16))).toBe(false);
    const replayed = await drive(
      replayAgent(
        stored,
        options({ endpoint: noEndpoint(), messages: said(`my key is ${SECRET}`) }),
        {
          secrets: [key],
        },
      ),
    );
    expect(replayed.outcome.kind).toBe('answer');
  });

  it('is not in a mismatch message, which previews each side in at most 200 characters', async () => {
    const stored = await recorded({ messages: said(`my key is ${SECRET}`) }, [key]);
    const long = `${'é'.repeat(300)} ${SECRET} 😀${'x'.repeat(300)}`;
    const error = (await failure(
      replayAgent(stored, options({ endpoint: noEndpoint(), messages: said(long) }), {
        secrets: [key],
      }),
    )) as ReplayMismatchError;
    expect(error).toBeInstanceOf(ReplayMismatchError);
    expect(error.stepIndex).toBe(0);
    const text = `${error.message} ${JSON.stringify(error.expected)} ${JSON.stringify(error.actual)}`;
    for (let i = 0; i + 8 <= SECRET.length; i++) {
      expect(text.includes(SECRET.slice(i, i + 8)), SECRET.slice(i, i + 8)).toBe(false);
    }
    expect(error.message.length).toBeLessThan(600);
    expect(error.message.isWellFormed()).toBe(true);
  });
});
