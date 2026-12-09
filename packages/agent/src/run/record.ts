// Folds a run's events into the shared RunRecord and RunStep (S§4.4), for the unit that writes
// them to the database. Ids come from the caller; times are the events' own. A run still going
// folds into a `running` record with the steps ended so far.
import { RunRecord, RunStep } from '@agentic-dasher/shared';
import { type RunSums, runSums } from './budget.ts';
import type { ModelCallEvent, RunEvent, ToolCallEvent } from './events.ts';
import { cutText } from './text.ts';
import { TOOL_NAME } from './tools.ts';

export interface RunIds {
  readonly runId: number;
  readonly profileId: number;
  /** The row id of the step at this index. */
  readonly stepId: (index: number) => number;
}

const iso = (ms: number) => new Date(ms).toISOString();

/** A provider string bounded for a column: null when empty, cut to `max` on a code point. */
function bounded(text: string | null, max: number): string | null {
  if (text === null || text === '') return null;
  return cutText(text, max);
}

function chatStep(e: ModelCallEvent, ids: RunIds): RunStep {
  const reply = e.reply;
  return {
    'gen_ai.operation.name': 'chat',
    id: ids.stepId(e.index),
    runId: ids.runId,
    profileId: ids.profileId,
    index: e.index,
    startedAt: iso(e.startedAt),
    endedAt: iso(e.endedAt),
    payload: JSON.parse(JSON.stringify({ request: e.request, attempts: e.attempts })),
    role: e.role,
    promptVersion: e.promptVersion,
    'gen_ai.provider.name': e.wire,
    'gen_ai.request.model': cutText(e.requestModel, 200),
    'gen_ai.response.model': bounded(reply?.responseModel ?? null, 200),
    'gen_ai.response.id': bounded(reply?.responseId ?? null, 200),
    'gen_ai.response.finish_reasons': (reply?.finishReasons ?? [])
      .filter((r) => r !== '')
      .slice(0, 16)
      .map((r) => cutText(r, 64)),
    ...e.usage,
    cost: e.cost,
  };
}

function toolStep(e: ToolCallEvent, ids: RunIds): RunStep {
  return {
    'gen_ai.operation.name': 'execute_tool',
    id: ids.stepId(e.index),
    runId: ids.runId,
    profileId: ids.profileId,
    index: e.index,
    startedAt: iso(e.startedAt),
    endedAt: iso(e.endedAt),
    payload: {
      name: e.name,
      arguments: e.rawArguments,
      executed: e.executed,
      content: e.content,
      isError: e.isError,
    },
    // A name the model made up that a step cannot hold is kept in the payload.
    'gen_ai.tool.name': TOOL_NAME.test(e.name) ? e.name : 'invalid_tool_name',
    'gen_ai.tool.call.id': bounded(e.callId, 200),
    refusal: e.refusal,
  };
}

/**
 * The run row and its step rows, parsed with the shared schemas (so a fold that would not parse
 * throws here, not in the database). Steps are in index order.
 */
export function foldRun(
  events: readonly RunEvent[],
  ids: RunIds,
): { readonly record: RunRecord; readonly steps: readonly RunStep[] } {
  const started = events.find((e) => e.type === 'run_started');
  if (started?.type !== 'run_started') throw new Error('foldRun: no run_started event');
  const ended = events.find((e) => e.type === 'run_ended');
  const calls = events.filter((e): e is ModelCallEvent => e.type === 'model_call');
  const tools = events.filter((e): e is ToolCallEvent => e.type === 'tool_call');
  const steps = [...calls.map((e) => chatStep(e, ids)), ...tools.map((e) => toolStep(e, ids))]
    .sort((a, b) => a.index - b.index)
    .map((s) => RunStep.parse(s));
  // Still running: the totals of the calls ended so far, summed as the run itself sums them.
  const totals: RunSums =
    ended?.type === 'run_ended'
      ? ended
      : runSums(
          calls,
          started.budget.maxSpend,
          events.flatMap((e) => (e.type === 'budget_hit' ? [e.budget] : [])),
        );
  const record = RunRecord.parse({
    id: ids.runId,
    profileId: ids.profileId,
    type: started.runType,
    status: ended?.type === 'run_ended' ? ended.status : 'running',
    startedAt: iso(started.at),
    endedAt: ended?.type === 'run_ended' ? iso(ended.at) : null,
    budget: started.budget,
    budgetHits: [...totals.budgetHits],
    turns: totals.turns,
    ...totals.usage,
    cost: totals.cost,
  });
  return { record, steps };
}
