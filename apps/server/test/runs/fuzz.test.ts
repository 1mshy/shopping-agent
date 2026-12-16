// The recorder over the real SQLite store with a store that fails at random (busy or not), 300
// seeds (from the second review of PR 71). Nothing escapes into the run; the store is reported at
// most twice (when the steps stop, and when the end is given up); the stored steps are a
// contiguous prefix with no duplicate; a running run's stored totals are the clean run's after as
// many steps; an ended run has the clean run's totals, and either every step and no report, or
// the steps it stored, a report, and a row that names exactly how many steps it did not store
// (B-1, the review of PR 71's last round: giving up on steps never gives up on the run row).
// Each seed has its own pending list, drained by the list's own retries before the checks (the
// fix round on PR 77): no end is left for the process-wide list.
import {
  type NewRun,
  type NewStep,
  PendingRunEnds,
  type RunEnd,
  type RunProgress,
  type RunStore,
  RunStoreBusyError,
  recordRun,
  runAgent,
} from '@agentic-dasher/agent';
import { wireFailure } from '@agentic-dasher/llm';
import { FakeAdapter, fakeReply } from '@agentic-dasher/llm/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RunsProcess } from '../../src/runs/index.ts';
import {
  agentOptions,
  callEcho,
  drive,
  endpointFor,
  store as makeStore,
  runRows,
  stepRows,
  T0,
  tempDatabase,
} from './harness.ts';

const NULL_USAGE = {
  'gen_ai.usage.input_tokens': null,
  'gen_ai.usage.cache_read.input_tokens': null,
  'gen_ai.usage.cache_write.input_tokens': null,
  'gen_ai.usage.output_tokens': null,
  'gen_ai.usage.reasoning.output_tokens': null,
};

function script() {
  return [
    { reply: callEcho('c1', 'a'), delayMs: 10 },
    { failure: wireFailure('server_error'), delayMs: 5 },
    { reply: callEcho('c2', 'b', { usage: NULL_USAGE }), delayMs: 10 },
    { reply: callEcho('c3', 'c'), delayMs: 10 },
    { reply: fakeReply('done'), delayMs: 10 },
  ];
}

/** xorshift32: the same sequence for a seed on every machine. */
function rng(seed: number) {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    return s / 2 ** 32;
  };
}

const totalsOf = (r: ReturnType<typeof runRows>[number]) => ({
  turns: r.turns,
  budgetHits: r.budgetHits,
  costSource: r.costSource,
  costNanos: r.costNanos,
  costCurrency: r.costCurrency,
  inputTokens: r.inputTokens,
  cacheReadInputTokens: r.cacheReadInputTokens,
  cacheWriteInputTokens: r.cacheWriteInputTokens,
  outputTokens: r.outputTokens,
  reasoningOutputTokens: r.reasoningOutputTokens,
});

beforeEach(() => {
  vi.useFakeTimers({ now: T0 });
});
afterEach(() => {
  vi.useRealTimers();
});

describe('random store failures', () => {
  it('leave a consistent prefix under every one of 300 seeds', async () => {
    // The clean run: its totals after k steps, and at the end.
    const clean = tempDatabase();
    const cleanStore = makeStore(clean.db, new RunsProcess('clean'));
    const after: unknown[] = [];
    const cleanWrapped: RunStore = {
      insertRun: (r: NewRun) => {
        const id = cleanStore.insertRun(r);
        after[0] = totalsOf(runRows(clean.db)[0] as never);
        return id;
      },
      insertStep: (id: number, s: NewStep, p: RunProgress) => {
        cleanStore.insertStep(id, s, p);
        after[s.index + 1] = totalsOf(runRows(clean.db)[0] as never);
      },
      endRun: (id: number, e: RunEnd) => cleanStore.endRun(id, e),
      release: (id: number) => cleanStore.release(id),
    };
    const rc = recordRun({ store: cleanWrapped, profileId: 1, secrets: [] });
    await drive(
      runAgent(agentOptions(endpointFor(new FakeAdapter(script())), { onEvent: rc.onEvent })),
    );
    const cleanFinal = totalsOf(runRows(clean.db)[0] as never);
    const cleanSteps = stepRows(clean.db).length;
    cleanStore.close();
    clean.cleanup();

    const problems: string[] = [];
    for (let seed = 1; seed <= 300; seed++) {
      const r = rng(seed);
      const t = tempDatabase();
      const real = makeStore(t.db, new RunsProcess(`p${seed}`));
      const maybe = <T>(fn: () => T): T => {
        const x = r();
        if (x < 0.25) throw new RunStoreBusyError('busy');
        if (x < 0.27) throw new Error('disk');
        return fn();
      };
      const flaky: RunStore = {
        insertRun: (run) => maybe(() => real.insertRun(run)),
        insertStep: (id, s, p) => maybe(() => real.insertStep(id, s, p)),
        endRun: (id, e) => maybe(() => real.endRun(id, e)),
        release: (id) => {
          if (r() < 0.3) throw new Error('release failed');
          real.release(id);
        },
      };
      let reports = 0;
      // Its own pending list, never the process's: drained below, so no end is left for another test.
      const pending = new PendingRunEnds();
      const recorder = recordRun({
        store: flaky,
        profileId: 1,
        secrets: [],
        pendingEnds: pending,
        onStoreError: () => {
          reports += 1;
          if (r() < 0.5) throw new Error('reporter throws');
        },
      });
      let escaped: unknown = null;
      try {
        await drive(
          runAgent(
            agentOptions(endpointFor(new FakeAdapter(script())), { onEvent: recorder.onEvent }),
          ),
        );
        // A busy end is retried for up to 30 s, then waits on the list, which tries it every 30 s.
        await vi.advanceTimersByTimeAsync(31_000);
        for (let pass = 0; pass < 100 && pending.size > 0; pass++) {
          await vi.advanceTimersByTimeAsync(30_000);
        }
      } catch (e) {
        escaped = e;
      }
      if (escaped !== null) problems.push(`seed ${seed}: escaped ${String(escaped)}`);
      if (pending.size > 0) problems.push(`seed ${seed}: ${pending.size} ends left on the list`);
      if (reports > 2) problems.push(`seed ${seed}: ${reports} reports`);
      if ((recorder.failure !== null) !== reports >= 1) {
        problems.push(`seed ${seed}: failure/report mismatch`);
      }
      const rows = runRows(t.db);
      const steps = stepRows(t.db);
      const idx = steps.map((s) => s.index);
      if (JSON.stringify(idx) !== JSON.stringify(idx.map((_, i) => i))) {
        problems.push(`seed ${seed}: step indexes ${JSON.stringify(idx)}`);
      }
      if (rows.length > 1) problems.push(`seed ${seed}: ${rows.length} runs`);
      const row = rows[0];
      if (row !== undefined) {
        const got = totalsOf(row);
        if (row.status === 'running') {
          if (JSON.stringify(got) !== JSON.stringify(after[steps.length])) {
            problems.push(
              `seed ${seed}: running with ${steps.length} steps, totals ${JSON.stringify(got)}`,
            );
          }
          if (recorder.failure === null) problems.push(`seed ${seed}: running without a report`);
        } else {
          const lost = (row.detail as { steps_not_recorded?: number } | null)?.steps_not_recorded;
          if (steps.length === cleanSteps) {
            if (lost !== undefined) problems.push(`seed ${seed}: every step, but ${lost} lost`);
            if (recorder.failure !== null) problems.push(`seed ${seed}: ended but failure`);
          } else {
            if (lost !== cleanSteps - steps.length) {
              problems.push(`seed ${seed}: ended with ${steps.length}/${cleanSteps}, lost ${lost}`);
            }
            if (recorder.failure === null) problems.push(`seed ${seed}: lost steps, no report`);
          }
          if (JSON.stringify(got) !== JSON.stringify(cleanFinal)) {
            problems.push(`seed ${seed}: end totals ${JSON.stringify(got)}`);
          }
        }
      } else if (steps.length > 0) {
        problems.push(`seed ${seed}: steps without run`);
      }
      real.close();
      t.cleanup();
    }
    expect(problems).toEqual([]);
  }, 120_000);
});
