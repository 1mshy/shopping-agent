// Stored-run replay (S§5.16 eval runner: "stored-run replay (all free in CI)"): a run read back from
// a store is run again through the harness with every model call answered from the record, and
// every tool either answered from the record or run live. No endpoint is called. The replay fails
// loudly, naming the step, wherever the run now differs from the one stored.
//
//   const result = await replayAgent(stored, options, { secrets: [key], tools: 'recorded' });
//
// What is compared (a mismatch names the step's index, or the run, and the JSON path):
// - the run: its type and its four budgets (maxTurns, deadlineMs, maxInputTokens, maxSpend);
// - the order of steps: each step the harness starts must be the stored step of that index, of the
//   same kind (model call or tool call), and every stored step must be replayed;
// - a model call's request on every attempt, as JSON, every field: system, messages, tools,
//   toolChoice, output, effort, maxOutputTokens, cachePrefix;
// - a model call's prompt version, endpoint role, wire and requested model, and how many attempts
//   it made, each a reply or a failure of the same kind as recorded;
// - a tool call's tool name, call id, raw arguments, whether it ran, its refusal, its result and
//   whether that was an error;
// - when the run ends (`check`): its status, turns, usage, cost and budget hits.
// Not compared: instants (of events, attempts and steps, and durations), the request's
// `deadlineAt`, and its AbortSignal. The replayed replies are the recorded ones, timing included.
//
// The stored run was scrubbed of the endpoint keys by the recorder (recorder.ts). The replay takes
// the same `secrets` and scrubs what the run now does the same way before comparing, so a run whose
// input held a key replays unchanged, and no mismatch carries a key: its message shows the step,
// the path and a preview of each side of at most 200 characters, cut on a code-point boundary.
import {
  type EndpointKey,
  type JsonValue,
  type WireAdapter,
  type WireEndpoint,
  type WireFailure,
  type WireReply,
  type WireRequest,
  type WireResult,
  wireFailure,
} from '@agentic-dasher/llm';
import type { LlmWire, RunStep } from '@agentic-dasher/shared';
import { isTruncatedPayload, scrubJson } from '../record/payload.ts';
import type { StoredRun } from '../record/store.ts';
import type { RunEvent } from '../run/events.ts';
import { type AgentOptions, type AgentResult, runAgent } from '../run/loop.ts';
import type { RunEndpoint, RunTotals } from '../run/run.ts';
import { cutText } from '../run/text.ts';
import type { Tool, ToolContext, ToolOutput } from '../run/tools.ts';

export interface ReplayOptions {
  /** The keys the recorder scrubbed (required, as for the recorder; `[]` for a keyless endpoint). */
  readonly secrets: readonly (EndpointKey | null)[];
  /** `recorded` (default): a tool call gets its recorded result. `live`: the tools run. */
  readonly tools?: 'recorded' | 'live';
  /**
   * Wait each recorded attempt's and tool's duration before answering, on `setTimeout` (so fake
   * timers drive it) and against the request's deadline read on `Date.now()`, as the fake adapter
   * does; a run whose decisions depended on time (a deadline hit) then replays the same. Default
   * false: every answer is immediate.
   */
  readonly recordedTiming?: boolean;
}

/**
 * A stored run that cannot be replayed, refused before anything is replayed: still running, ended
 * by someone other than the harness (interrupted, or stopped by its caller's code), with a step
 * missing, or with a step's payload trimmed or truncated.
 */
export class ReplayUnavailableError extends Error {
  override name = 'ReplayUnavailableError';
}

/** Where the replayed run differs from the stored one. */
export class ReplayMismatchError extends Error {
  override name = 'ReplayMismatchError';
  /** The step's index; null for the run's totals or a call outside any step. */
  readonly stepIndex: number | null;
  /** What differs, as a JSON path into the compared value. */
  readonly path: string;
  /** The two sides, already scrubbed of the replay's secrets. */
  readonly expected: unknown;
  readonly actual: unknown;

  constructor(stepIndex: number | null, path: string, expected: unknown, actual: unknown) {
    const where = stepIndex === null ? 'the run' : `step ${stepIndex}`;
    // cutText cuts on a code-point boundary and leaves the text well-formed.
    const show = (v: unknown) => cutText(JSON.stringify(v) ?? String(v), 200);
    super(
      `replay differs at ${where}, ${path}: recorded ${show(expected)}, replayed ${show(actual)}`,
    );
    this.stepIndex = stepIndex;
    this.path = path;
    this.expected = expected;
    this.actual = actual;
  }
}

interface AttemptJson {
  readonly startedAt: number;
  readonly endedAt: number;
  readonly reply: WireReply | null;
  readonly failure: WireFailure | null;
}

type ChatStep = Extract<RunStep, { 'gen_ai.operation.name': 'chat' }>;
type ToolStep = Extract<RunStep, { 'gen_ai.operation.name': 'execute_tool' }>;

interface ChatRecording {
  readonly step: ChatStep;
  readonly request: JsonValue;
  readonly attempts: readonly AttemptJson[];
}

interface ToolPayload {
  readonly name: string;
  readonly arguments: string;
  readonly executed: boolean;
  readonly content: string;
  readonly isError: boolean;
}

interface ToolRecording {
  readonly step: ToolStep;
  readonly payload: ToolPayload;
  used: boolean;
}

/** A JSON copy: drops what JSON cannot hold (an AbortSignal, undefined). */
const toJson = (value: unknown): JsonValue => JSON.parse(JSON.stringify(value)) as JsonValue;

/** As the record holds a provider string (run/record.ts): null when empty, cut to `max`. */
const bounded = (text: string, max: number): string | null =>
  text === '' ? null : cutText(text, max);

/** The first place two JSON values differ, as a path, or null when they are equal. */
export function firstDifference(
  expected: unknown,
  actual: unknown,
  path = '$',
): { readonly path: string; readonly expected: unknown; readonly actual: unknown } | null {
  if (Array.isArray(expected) && Array.isArray(actual)) {
    for (let i = 0; i < Math.max(expected.length, actual.length); i++) {
      const d = firstDifference(expected[i], actual[i], `${path}[${i}]`);
      if (d !== null) return d;
    }
    return null;
  }
  const isObject = (v: unknown): v is Record<string, unknown> =>
    typeof v === 'object' && v !== null && !Array.isArray(v);
  if (isObject(expected) && isObject(actual)) {
    const keys = [...new Set([...Object.keys(expected), ...Object.keys(actual)])].sort();
    for (const k of keys) {
      const d = firstDifference(expected[k], actual[k], `${path}.${k}`);
      if (d !== null) return d;
    }
    return null;
  }
  return Object.is(expected, actual) ? null : { path, expected, actual };
}

function asObject(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Resolves after `ms` on setTimeout, or at once when the signal fires; never rejects. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (ms <= 0 || signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

export class Replay {
  readonly #record: StoredRun['record'];
  readonly #steps = new Map<number, RunStep>();
  readonly #chats = new Map<number, ChatRecording>();
  readonly #tools: ToolRecording[] = [];
  readonly #seen = new Set<number>();
  readonly #mode: 'recorded' | 'live';
  readonly #timing: boolean;
  readonly #keys: readonly EndpointKey[];
  readonly #firstWire: LlmWire;
  #current: { readonly chat: ChatRecording; attempt: number } | null = null;
  #mismatch: ReplayMismatchError | null = null;
  /** Answers the run's model calls from the record. */
  readonly adapter: WireAdapter;

  constructor(stored: StoredRun, options: ReplayOptions) {
    this.#record = stored.record;
    this.#mode = options.tools ?? 'recorded';
    this.#timing = options.recordedTiming ?? false;
    this.#keys = options.secrets.filter((k): k is EndpointKey => k !== null);
    const id = stored.record.id;
    if (stored.record.status === 'running') {
      throw new ReplayUnavailableError(`run ${id} has not ended`);
    }
    if (stored.endReason !== null) {
      throw new ReplayUnavailableError(
        `run ${id} was not ended by the harness: ${stored.endReason}`,
      );
    }
    const indexes = new Set(stored.steps.map((s) => s.index));
    for (let i = 0; i < stored.steps.length; i++) {
      if (!indexes.has(i)) throw new ReplayUnavailableError(`run ${id}: step ${i} is missing`);
    }
    let wire: LlmWire | null = null;
    for (const step of stored.steps) {
      const payload = step.payload;
      if (payload === null || isTruncatedPayload(payload)) {
        const why = payload === null ? 'trimmed' : 'truncated';
        throw new ReplayUnavailableError(`step ${step.index}'s payload was ${why}`);
      }
      this.#steps.set(step.index, step);
      if (step['gen_ai.operation.name'] === 'chat') {
        const p = asObject(payload);
        if (p === null || !Array.isArray(p.attempts) || p.request === undefined) {
          throw new ReplayUnavailableError(`step ${step.index}'s payload is not a model call's`);
        }
        wire ??= step['gen_ai.provider.name'] as LlmWire;
        this.#chats.set(step.index, {
          step,
          request: p.request as JsonValue,
          attempts: p.attempts as AttemptJson[],
        });
      } else {
        this.#tools.push({ step, payload: payload as unknown as ToolPayload, used: false });
      }
    }
    this.#firstWire = wire ?? 'chat_completions';
    const replay = this;
    this.adapter = {
      /** The wire of the model-call step under way (a run may call endpoints on several wires). */
      get wire(): LlmWire {
        return replay.#wire();
      },
      call: (endpoint, request) => this.#call(endpoint, request),
    };
  }

  /** The first difference found so far, or null. */
  get mismatch(): ReplayMismatchError | null {
    return this.#mismatch;
  }

  /** The endpoint with its adapter replaced by the replay's; role, prices and breaker are kept. */
  endpoint(base: RunEndpoint): RunEndpoint {
    return { ...base, adapter: this.adapter };
  }

  /** The run's tools: with `recorded`, each answers with its recorded result and runs nothing. */
  tools(tools: readonly Tool[]): Tool[] {
    if (this.#mode === 'live') return [...tools];
    return tools.map((tool) => ({
      ...tool,
      execute: (_args: unknown, context: ToolContext) =>
        this.#recordedTool(tool.definition.name, context),
    }));
  }

  /** The run's `onEvent` (pass it, or the run cannot be followed): checks each step as it ends. */
  readonly onEvent = (event: RunEvent): void => {
    if (this.#mismatch !== null) return;
    switch (event.type) {
      case 'run_started':
        this.#runStarted(event);
        return;
      case 'step_started': {
        const step = this.#steps.get(event.index);
        if (step === undefined) {
          this.#fail(event.index, '$.step', null, event.operation);
          return;
        }
        if (step['gen_ai.operation.name'] !== event.operation) {
          this.#fail(event.index, '$.operation', step['gen_ai.operation.name'], event.operation);
          return;
        }
        const chat = this.#chats.get(event.index);
        if (chat !== undefined) this.#current = { chat, attempt: 0 };
        return;
      }
      case 'model_call':
        this.#modelCall(event);
        return;
      case 'tool_call':
        this.#toolCall(event);
        return;
      default:
        return;
    }
  };

  /** Throws the first difference: a step, a step not replayed, or the run's totals. */
  check(totals: RunTotals): void {
    if (this.#mismatch !== null) throw this.#mismatch;
    for (const index of [...this.#steps.keys()].sort((a, b) => a - b)) {
      if (!this.#seen.has(index)) {
        throw new ReplayMismatchError(index, '$.step', 'replayed', 'not replayed');
      }
    }
    const r = this.#record;
    const expected = {
      status: r.status,
      turns: r.turns,
      budgetHits: r.budgetHits,
      cost: r.cost,
      usage: {
        'gen_ai.usage.input_tokens': r['gen_ai.usage.input_tokens'],
        'gen_ai.usage.cache_read.input_tokens': r['gen_ai.usage.cache_read.input_tokens'],
        'gen_ai.usage.cache_write.input_tokens': r['gen_ai.usage.cache_write.input_tokens'],
        'gen_ai.usage.output_tokens': r['gen_ai.usage.output_tokens'],
        'gen_ai.usage.reasoning.output_tokens': r['gen_ai.usage.reasoning.output_tokens'],
      },
    };
    const actual = toJson({
      status: totals.status,
      turns: totals.turns,
      budgetHits: totals.budgetHits,
      cost: totals.cost,
      usage: totals.usage,
    });
    const d = firstDifference(expected, actual, '$.totals');
    if (d !== null) throw new ReplayMismatchError(null, d.path, d.expected, d.actual);
  }

  #fail(stepIndex: number | null, path: string, expected: unknown, actual: unknown): void {
    const clean = (v: unknown) => (v === undefined ? v : scrubJson(toJson(v), this.#keys));
    this.#mismatch ??= new ReplayMismatchError(stepIndex, path, clean(expected), clean(actual));
  }

  /** What the run now does, as JSON scrubbed the way the recorder scrubbed what it stored. */
  #scrubbed(value: unknown): JsonValue {
    return scrubJson(toJson(value), this.#keys);
  }

  #wire(): LlmWire {
    const current = this.#current;
    return current === null
      ? this.#firstWire
      : (current.chat.step['gen_ai.provider.name'] as LlmWire);
  }

  /** The run's type and budgets against the record's. */
  #runStarted(event: Extract<RunEvent, { type: 'run_started' }>): void {
    const expected = { type: this.#record.type, budget: this.#record.budget };
    const actual = this.#scrubbed({ type: event.runType, budget: event.budget });
    const d = firstDifference(expected, actual, '$.run');
    if (d !== null) this.#fail(null, d.path, d.expected, d.actual);
  }

  async #call(_endpoint: WireEndpoint, request: WireRequest): Promise<WireResult> {
    const current = this.#current;
    if (this.#mismatch === null && current === null) {
      this.#fail(null, '$.call', 'a started model-call step', 'a model call outside one');
    }
    if (this.#mismatch !== null || current === null) return this.#stopped();
    const { chat } = current;
    const index = chat.step.index;
    if (current.attempt >= chat.attempts.length) {
      this.#fail(index, '$.attempts', chat.attempts.length, current.attempt + 1);
      return this.#stopped();
    }
    const { signal: _signal, deadlineAt, ...rest } = request;
    const { deadlineAt: _recorded, ...expected } = asObject(chat.request) ?? {};
    const d = firstDifference(expected, this.#scrubbed(rest), '$.request');
    if (d !== null) {
      this.#fail(index, d.path, d.expected, d.actual);
      return this.#stopped();
    }
    const attempt = chat.attempts[current.attempt] as AttemptJson;
    current.attempt += 1;
    if (this.#timing) {
      // The recorded duration, but never past the deadline this attempt works to now.
      const ms = Math.min(attempt.endedAt - attempt.startedAt, deadlineAt - Date.now());
      await pause(ms, request.signal);
      if (request.signal.aborted) return { ok: false, failure: wireFailure('aborted') };
    }
    if (attempt.reply !== null) return { ok: true, reply: attempt.reply };
    if (attempt.failure !== null) return { ok: false, failure: attempt.failure };
    this.#fail(index, `$.attempts[${current.attempt - 1}]`, 'a reply or a failure', null);
    return this.#stopped();
  }

  /** What every model call gets once the replay has failed: a failure the run does not retry. */
  #stopped(): WireResult {
    const message = `replay stopped: ${this.#mismatch?.message ?? 'no recorded answer'}`;
    return { ok: false, failure: wireFailure('bad_request', { message }) };
  }

  async #recordedTool(name: string, context: ToolContext): Promise<ToolOutput> {
    const callId = bounded(context.callId, 200);
    const recording = this.#tools.find(
      (t) =>
        !t.used &&
        t.payload.executed &&
        t.payload.name === name &&
        t.step['gen_ai.tool.call.id'] === callId,
    );
    if (recording === undefined) {
      this.#fail(null, '$.tool', 'a recorded run of this tool call', { name, callId });
      return { content: 'replay: no recorded result for this tool call', isError: true };
    }
    recording.used = true;
    if (this.#timing) {
      const ms = Date.parse(recording.step.endedAt) - Date.parse(recording.step.startedAt);
      await pause(ms, context.signal);
    }
    return { content: recording.payload.content, isError: recording.payload.isError };
  }

  #modelCall(event: Extract<RunEvent, { type: 'model_call' }>): void {
    this.#current = null;
    this.#seen.add(event.index);
    const chat = this.#chats.get(event.index);
    if (chat === undefined) {
      this.#fail(event.index, '$.step', null, 'model_call');
      return;
    }
    const s = chat.step;
    const expected = {
      promptVersion: s.promptVersion,
      role: s.role,
      wire: s['gen_ai.provider.name'],
      requestModel: s['gen_ai.request.model'],
      attempts: chat.attempts.map((a) => a.failure?.kind ?? 'reply'),
    };
    const actual = this.#scrubbed({
      promptVersion: event.promptVersion,
      role: event.role,
      wire: event.wire,
      requestModel: cutText(event.requestModel, 200),
      attempts: event.attempts.map((a) => a.failure?.kind ?? 'reply'),
    });
    const d = firstDifference(expected, actual);
    if (d !== null) this.#fail(event.index, d.path, d.expected, d.actual);
  }

  #toolCall(event: Extract<RunEvent, { type: 'tool_call' }>): void {
    this.#seen.add(event.index);
    const step = this.#steps.get(event.index);
    if (step?.['gen_ai.operation.name'] !== 'execute_tool') {
      this.#fail(event.index, '$.step', null, 'tool_call');
      return;
    }
    const p = step.payload as unknown as ToolPayload;
    const expected = {
      name: p.name,
      callId: step['gen_ai.tool.call.id'],
      arguments: p.arguments,
      executed: p.executed,
      refusal: step.refusal,
      content: p.content,
      isError: p.isError,
    };
    const actual = this.#scrubbed({
      name: event.name,
      callId: bounded(event.callId, 200),
      arguments: event.rawArguments,
      executed: event.executed,
      refusal: event.refusal,
      content: event.content,
      isError: event.isError,
    });
    const d = firstDifference(expected, actual);
    if (d !== null) this.#fail(event.index, d.path, d.expected, d.actual);
  }
}

/** A replay of a stored run; see `Replay`. Throws ReplayUnavailableError for a run it cannot. */
export function createReplay(stored: StoredRun, options: ReplayOptions): Replay {
  return new Replay(stored, options);
}

/**
 * Runs `options` again through `runAgent` against the stored run: its endpoint's adapter and, with
 * `recorded` tools, its tools answered from the record. Returns the result when the run is the
 * stored one, step for step and in its totals; throws ReplayMismatchError at the first difference.
 */
export async function replayAgent<F>(
  stored: StoredRun,
  options: AgentOptions<F>,
  replayOptions: ReplayOptions,
): Promise<AgentResult<F>> {
  const replay = createReplay(stored, replayOptions);
  const outer = options.onEvent;
  const result = await runAgent({
    ...options,
    endpoint: replay.endpoint(options.endpoint),
    tools: replay.tools(options.tools),
    onEvent: (event) => {
      replay.onEvent(event);
      outer?.(event);
    },
  });
  replay.check(result);
  return result;
}

const TIME_KEYS = new Set(['at', 'startedAt', 'endedAt', 'deadlineAt']);

/**
 * A run's events as JSON with every instant left out (`at`, `startedAt`, `endedAt`,
 * `deadlineAt`, at any depth): what a replay reproduces exactly.
 */
export function eventsModuloTime(events: readonly RunEvent[]): JsonValue {
  const strip = (value: JsonValue): JsonValue => {
    if (Array.isArray(value)) return value.map(strip);
    if (value === null || typeof value !== 'object') return value;
    return Object.fromEntries(
      Object.entries(value as Record<string, JsonValue>)
        .filter(([k]) => !TIME_KEYS.has(k))
        .map(([k, v]) => [k, strip(v)]),
    );
  };
  return strip(toJson(events));
}
