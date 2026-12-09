// Test harness for the run records: a temporary SQLite file migrated by the real migrations with
// the default profile, a scripted harness run (the fake adapter of @agentic-dasher/llm/testing on
// Vitest's fake timers), and raw readers for the two tables.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type AgentOptions,
  type AgentResult,
  defineTool,
  type NewRun,
  type NewStep,
  type RunEndpoint,
  type RunProgress,
  recordRun,
  runAgent,
  type Tool,
} from '@agentic-dasher/agent';
import {
  type Database,
  ensureDefaultProfile,
  migrate,
  openDatabase,
  schema,
} from '@agentic-dasher/db';
import { type EndpointKey, toolCall, type WireReply } from '@agentic-dasher/llm';
import { FakeAdapter, type FakeStep, fakeReply } from '@agentic-dasher/llm/testing';
import { type EndpointPrices, type RunBudget, UNKNOWN_CAPABILITIES } from '@agentic-dasher/shared';
import { asc, sql } from 'drizzle-orm';
import { vi } from 'vitest';
import { z } from 'zod';
import type { RunsProcess } from '../../src/runs/index.ts';
import { createSqliteRunStore, type SqliteRunStore } from '../../src/runs/index.ts';

export const T0 = Date.UTC(2026, 11, 7, 12, 0, 0);
export const DAY = 24 * 60 * 60 * 1000;

/** A temporary database file; `open` gives another connection to it (another process). */
export function tempDatabase(): { db: Database; open: () => Database; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'agentic-dasher-runs-'));
  const file = join(dir, 'test.db');
  const connections: Database[] = [];
  const open = () => {
    const db = openDatabase(file);
    migrate(db);
    ensureDefaultProfile(db);
    connections.push(db);
    return db;
  };
  const db = open();
  return {
    db,
    open,
    cleanup: () => {
      for (const c of connections) {
        try {
          c.close();
        } catch {
          // Already closed by the test.
        }
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** Every token costs 1,000 nano-units in every part. */
export const PRICES: EndpointPrices = {
  currency: 'USD',
  standard: {
    inputNanosPerMTok: 1_000_000_000,
    outputNanosPerMTok: 1_000_000_000,
    cacheReadNanosPerMTok: 1_000_000_000,
    cacheWriteNanosPerMTok: 1_000_000_000,
  },
  longPrompt: null,
};

export function endpointFor(
  fake: FakeAdapter,
  patch: { prices?: EndpointPrices | null; key?: EndpointKey | null; open?: boolean } = {},
): RunEndpoint {
  return {
    adapter: fake,
    endpoint: {
      baseUrl: 'http://127.0.0.1:8080/v1',
      model: 'fake-model',
      key: patch.key ?? null,
      capabilities: UNKNOWN_CAPABILITIES,
    },
    role: 'chat',
    prices: patch.prices === undefined ? PRICES : patch.prices,
    breaker: {
      isOpen: () => patch.open ?? false,
      recordSuccess: () => {},
      recordFailure: () => {},
    },
  };
}

export function budget(patch: Partial<RunBudget> = {}): RunBudget {
  return {
    maxTurns: 8,
    deadlineMs: 60_000,
    maxInputTokens: 1_000_000,
    maxSpend: { amountNanos: 1_000_000_000, currency: 'USD' },
    ...patch,
  };
}

export const echo = defineTool({
  definition: {
    name: 'echo',
    description: 'Echoes its text.',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    strict: true,
  },
  schema: z.strictObject({ text: z.string() }),
  execute: ({ text }) => `echo:${text}`,
});

export function callEcho(id: string, text: string, overrides: Partial<WireReply> = {}): WireReply {
  return fakeReply([toolCall(id, 'echo', JSON.stringify({ text }))], overrides);
}

export function agentOptions(
  endpoint: RunEndpoint,
  patch: Partial<AgentOptions<string>> = {},
): AgentOptions<string> {
  return {
    type: 'chat',
    budget: budget(),
    endpoint,
    promptVersion: 'chat-1',
    system: [{ text: 'You help people shop.' }],
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Find a kettle.' }] }],
    tools: [echo] as readonly Tool[],
    effort: 'low',
    maxOutputTokens: 1000,
    finisher: (state) => `finisher:${state.reason.kind}`,
    ...patch,
  };
}

/** Runs the fake timers until the promise settles. */
export async function drive<T>(promise: Promise<T>): Promise<T> {
  let done = false;
  const mark = () => {
    done = true;
  };
  promise.then(mark, mark);
  for (let i = 0; i < 10_000; i++) {
    await vi.advanceTimersByTimeAsync(0);
    if (done) break;
    await vi.advanceTimersToNextTimerAsync();
  }
  return promise;
}

/** A harness run recorded into a SQLite store; the run's result and its id. */
export async function recordInto(
  store: SqliteRunStore,
  script: readonly FakeStep[],
  make: (fake: FakeAdapter) => AgentOptions<string>,
  secrets: readonly (EndpointKey | null)[] = [],
): Promise<{ result: AgentResult<string>; runId: number }> {
  const recorder = recordRun({
    store,
    profileId: 1,
    secrets,
    onStoreError: (failure) => {
      throw new Error(`the store failed: ${String(failure.error)}`);
    },
  });
  const fake = new FakeAdapter(script);
  const result = await drive(runAgent({ ...make(fake), onEvent: recorder.onEvent }));
  if (recorder.failure !== null) throw recorder.failure.error;
  if (recorder.runId === null) throw new Error('no run was recorded');
  return { result, runId: recorder.runId };
}

export function store(
  db: Database,
  process?: RunsProcess,
  extra: Partial<Parameters<typeof createSqliteRunStore>[0]> = {},
): SqliteRunStore {
  return createSqliteRunStore({ db, ...(process ? { process } : {}), ...extra });
}

export const runRows = (db: Database) =>
  db.orm.select().from(schema.run).orderBy(asc(schema.run.id)).all();
export const stepRows = (db: Database) =>
  db.orm.select().from(schema.runStep).orderBy(asc(schema.runStep.id)).all();

export const iso = (ms: number) => new Date(ms).toISOString();

/** Totals of a run with no step yet. */
export const ZERO_PROGRESS: RunProgress = {
  turns: 0,
  budgetHits: [],
  cost: { source: 'settings', amountNanos: 0, currency: 'USD' },
  'gen_ai.usage.input_tokens': 0,
  'gen_ai.usage.cache_read.input_tokens': 0,
  'gen_ai.usage.cache_write.input_tokens': 0,
  'gen_ai.usage.output_tokens': 0,
  'gen_ai.usage.reasoning.output_tokens': 0,
};

/** A run as it starts, at `at`. */
export function startedRun(at = T0, patch: Partial<NewRun> = {}): NewRun {
  return {
    profileId: 1,
    type: 'chat',
    status: 'running',
    startedAt: iso(at),
    endedAt: null,
    budget: budget(),
    ...ZERO_PROGRESS,
    ...patch,
  };
}

/** A tool step at `index` that ran from `startedAt` to `endedAt`, with a small payload. */
export function toolStep(index: number, startedAt = T0, endedAt = startedAt): NewStep {
  return {
    'gen_ai.operation.name': 'execute_tool',
    index,
    startedAt: iso(startedAt),
    endedAt: iso(endedAt),
    payload: {
      name: 'echo',
      arguments: '{"text":"a"}',
      executed: true,
      content: 'echo:a',
      isError: false,
    },
    'gen_ai.tool.name': 'echo',
    'gen_ai.tool.call.id': `call-${index}`,
    refusal:
      index % 2 === 1 ? { code: 'repeated_call', whatTheEngineSaw: 'a call', hint: 'Stop.' } : null,
  };
}

/** Every value of both tables, raw, as one JSON text. */
export function everything(db: Database): string {
  return JSON.stringify([
    db.orm.all(sql`select * from run`),
    db.orm.all(sql`select * from run_step`),
  ]);
}
