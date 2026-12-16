// P2-H2, case H: with the depth bound at the wire adapters (`toolCall` keeps arguments nested
// deeper than MODEL_VALUE_MAX_DEPTH unparsed, their text only), a run whose model reply holds such
// a call reaches the harness and the recorder as text: `inputTokenBound` does not throw, the call
// is an invalid call, and no model-call step of the run is the truncation marker (PR 77's review:
// after one deep call every later step was a marker, and the run could not be replayed).
import { MODEL_VALUE_MAX_DEPTH, toolCall } from '@agentic-dasher/llm';
import { FakeAdapter, fakeReply } from '@agentic-dasher/llm/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  isTruncatedPayload,
  PendingRunEnds,
  type RecorderFailure,
  type RunEvent,
  recordRun,
  runAgent,
} from '../src/index.ts';
import { MemoryRunStore } from '../src/testing.ts';
import { agentOptions, drive, endpointFor, useFakeClock } from './helpers.ts';

beforeEach(useFakeClock);
afterEach(() => {
  vi.useRealTimers();
});

const nest = (depth: number) => `${'['.repeat(depth)}${']'.repeat(depth)}`;

describe('H: a model reply holding a tool call nested too deep', () => {
  it.each([MODEL_VALUE_MAX_DEPTH + 1, 5000, 100_000])(
    'arguments %i deep: the call is kept as text, no model-call step is the marker, the run completes',
    async (depth) => {
      const raw = `{"text":"a","d":${nest(depth)}}`;
      const store = new MemoryRunStore();
      const failures: RecorderFailure[] = [];
      const recorder = recordRun({
        store,
        profileId: 1,
        secrets: [],
        pendingEnds: new PendingRunEnds(),
        onStoreError: (f) => failures.push(f),
      });
      const events: RunEvent[] = [];
      const fake = new FakeAdapter([
        { reply: fakeReply([toolCall('c1', 'echo', raw)]) },
        { reply: fakeReply([toolCall('c2', 'echo', '{"text":"b"}')]) },
        { reply: fakeReply('done') },
      ]);
      const result = await drive(
        runAgent(
          agentOptions(endpointFor(fake), {
            onEvent: (e) => {
              events.push(e);
              recorder.onEvent(e);
            },
          }),
        ),
      );
      expect(result.turns).toBe(3);
      expect(failures).toEqual([]);
      const stored = store.getRun(1);
      expect(stored?.record.status).toBe('completed');
      // inputTokenBound ran on each of the three requests without throwing.
      expect(events.filter((e) => e.type === 'model_call')).toHaveLength(3);
      expect(stored?.steps).toHaveLength(5);
      for (const s of stored?.steps ?? []) {
        expect(isTruncatedPayload(s.payload), `step ${s.index}`).toBe(false);
      }
      // The deep call is held as its text in every later model call's transcript.
      expect(JSON.stringify(stored?.steps.at(-1)?.payload)).toContain(nest(Math.min(depth, 50)));
    },
  );
});
