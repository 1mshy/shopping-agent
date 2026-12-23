// The run loop (S§5.7): model call, tools, repeat until the model answers or something stops it.
// A budget, three invalid calls or three identical calls stop it mid-task: the loop then makes one
// tool-less final call and, when that call cannot be made or comes back empty, refused, cut or
// failed, ends with the caller's deterministic finisher. The loop keeps what that call needs: the
// last turn (with one turn left the next call is the final call), the last `finalCallMs` of the
// deadline (normal calls and tools work to the deadline less that slice), and, before each normal
// call, money for a final call on the transcript so far. The finisher runs alone when the run was
// cancelled, the endpoint's breaker is open (the run then fails, as when the breaker refuses a
// normal call), or the transcript grew past what the money left covers. Hitting a budget is not a failure: the run completes with its hits listed.
// A caller may send an answer back, once (`sendBack`): the model writes it again with no tool.
import {
  type JsonObject,
  type Message,
  type SystemBlock,
  type ToolCallPart,
  type ToolDefinition,
  textOf,
  toolCallsOf,
  type WireReply,
} from '@agentic-dasher/llm';
import type { BudgetKind, ReasoningEffort, Refusal } from '@agentic-dasher/shared';
import type { FinishReason, RunEvent } from './events.ts';
import {
  type CallSpec,
  type Run,
  type RunEndpoint,
  type RunOptions,
  type RunTotals,
  startRun,
} from './run.ts';
import { cutText } from './text.ts';
import {
  type BeforeToolCall,
  checkCall,
  refusal,
  refusalContent,
  repeatKey,
  TOOL_NAME,
  type Tool,
} from './tools.ts';

/** At this many invalid calls in a run the loop forces a finish (S§5.7). */
export const INVALID_CALL_CAP = 3;
/** At this many identical calls (same tool, same canonical arguments) the loop forces a finish. */
export const REPEAT_CAP = 3;

/** What became of the forced finish's final call; `not_attempted` when there was none. */
export type FinalCallOutcome =
  | 'not_attempted'
  | 'not_allowed'
  | 'empty'
  | 'refused'
  | 'truncated'
  | 'tool_call'
  | 'failed';

export interface ToolCallRecord {
  readonly callId: string;
  readonly name: string;
  readonly arguments: JsonObject | null;
  readonly rawArguments: string;
  readonly executed: boolean;
  readonly refusal: Refusal | null;
  readonly content: string;
  readonly isError: boolean;
}

/** What the deterministic finisher is built from. */
export interface FinisherState {
  readonly reason: FinishReason;
  readonly transcript: readonly Message[];
  readonly toolCalls: readonly ToolCallRecord[];
  readonly lastReply: WireReply | null;
  readonly turns: number;
  readonly budgetHits: readonly BudgetKind[];
}

export type RunOutcome<F> =
  /** The model answered (`forced`: in the final call of a forced finish). */
  | { readonly kind: 'answer'; readonly reply: WireReply; readonly forced: boolean }
  /** The model refused (a typed stop outcome); the finisher's output stands in. */
  | {
      readonly kind: 'refusal';
      readonly category: string | null;
      readonly explanation: string | null;
      readonly output: F;
    }
  | {
      readonly kind: 'finisher';
      readonly reason: FinishReason;
      readonly finalCall: FinalCallOutcome;
      readonly output: F;
    };

/** What to do with a reply cut short by the output cap or the context window. */
export type TruncatedPolicy = 'finisher' | 'forced_finish' | 'answer';

export interface AgentOptions<F> extends RunOptions {
  readonly endpoint: RunEndpoint;
  readonly promptVersion: string;
  readonly system: readonly SystemBlock[];
  /** The transcript so far; the loop only appends to its own copy. */
  readonly messages: readonly Message[];
  /** The run's allow-list: no other tool is ever run. */
  readonly tools: readonly Tool[];
  readonly effort: ReasoningEffort;
  readonly maxOutputTokens: number;
  /** The final call's output cap; the normal one when absent. */
  readonly finalMaxOutputTokens?: number;
  /**
   * The end of the deadline kept for the final call: normal calls and tools work to `deadlineAt -
   * finalCallMs`. A whole number of milliseconds below the deadline; default
   * `Math.min(15_000, Math.floor(deadlineMs / 5))`.
   */
  readonly finalCallMs?: number;
  readonly cachePrefix?: boolean;
  /** A pure function from run state to the result, for every way the model does not answer. */
  readonly finisher: (state: FinisherState) => F;
  readonly beforeToolCall?: BeforeToolCall;
  /**
   * Asked after each turn's tool results are in: true ends the run through the finisher (reason
   * `finished`, no final call), as a `finish` tool ends a store run. Checked before the invalid-call
   * and repeat detectors, since a finished task needs no forced finish.
   */
  readonly finishTurn?: (state: Omit<FinisherState, 'reason'>) => boolean;
  /** Default `finisher`. */
  readonly onTruncated?: (reply: WireReply) => TruncatedPolicy;
  /**
   * Rewrites the messages sent (not the transcript kept) before each call: Phase 6's snapshot
   * pruning. Unsafe on a wire whose opaque parts are valid only while the history before them is
   * unchanged (thinking blocks on the Messages wire, S§5.7): there it must leave every turn that
   * carries an opaque part, and everything before it, as it was. With no hook nothing sent is
   * ever rewritten.
   */
  readonly transformContext?: (messages: readonly Message[]) => readonly Message[];
  /**
   * Asked of an answer before it is taken, once a run: words to send it back with, or null to take
   * it. The model then writes it once more (`#again`). Not asked of an answer that holds no text or
   * was cut, nor of a forced finish's, whose call is the run's last.
   */
  readonly sendBack?: (reply: WireReply, toolCalls: readonly ToolCallRecord[]) => string | null;
}

export interface AgentResult<F> extends RunTotals {
  readonly outcome: RunOutcome<F>;
  /** Append-only: the caller's messages, then every reply and tool result in order. */
  readonly transcript: readonly Message[];
  readonly toolCalls: readonly ToolCallRecord[];
  readonly events: readonly RunEvent[];
}

interface Planned {
  readonly index: number;
  readonly position: number;
  readonly call: ToolCallPart;
  readonly tool: Tool;
  readonly args: unknown;
}

interface ToolResult {
  readonly content: string;
  readonly isError: boolean;
}

const errorContent = (error: string, message: string) => JSON.stringify({ error, message });
const CANCELLED: ToolResult = {
  content: errorContent('cancelled', 'The run was cancelled before the tool finished.'),
  isError: true,
};
const DEADLINE: ToolResult = {
  content: errorContent('deadline', 'The run reached its deadline before the tool finished.'),
  isError: true,
};

/**
 * What a tool returned, as the model sees it: a string, or an object whose `content` is text (a
 * string, number or boolean). Null for anything else, a `content` getter that throws included: a
 * tool's output never breaks the run.
 */
function toolResult(out: unknown): ToolResult | null {
  try {
    if (typeof out === 'string') return { content: out, isError: false };
    if (typeof out !== 'object' || out === null) return null;
    const { content, isError } = out as { readonly content?: unknown; readonly isError?: unknown };
    const text =
      typeof content === 'string' || typeof content === 'number' || typeof content === 'boolean'
        ? String(content)
        : null;
    return text === null ? null : { content: text, isError: isError === true };
  } catch {
    return null;
  }
}

/** The text of what a tool threw; never throws itself. */
function errorText(error: unknown): string {
  try {
    return error instanceof Error ? error.message : String(error);
  } catch {
    return 'the tool threw a value that has no text';
  }
}

/**
 * Runs the loop under a run of its own (started here, ended here). Throws only for a programming
 * error (a tool name a run step cannot hold, a finisher that throws); the run then ends `failed`.
 */
export async function runAgent<F>(options: AgentOptions<F>): Promise<AgentResult<F>> {
  const tools = new Map<string, Tool>();
  for (const tool of options.tools) {
    const name = tool.definition.name;
    if (!TOOL_NAME.test(name))
      throw new Error(
        `runAgent: the tool name ${JSON.stringify(name)} is not [a-z][a-z0-9_]{0,63}`,
      );
    if (tools.has(name))
      throw new Error(`runAgent: the tool name ${JSON.stringify(name)} is offered twice`);
    tools.set(name, tool);
  }
  const definitions: readonly ToolDefinition[] = structuredClone(
    [...tools.values()].map((t) => t.definition),
  );
  const deadlineMs = options.budget?.deadlineMs;
  const finalCallMs = options.finalCallMs;
  if (
    finalCallMs !== undefined &&
    !(
      Number.isSafeInteger(finalCallMs) &&
      finalCallMs >= 0 &&
      typeof deadlineMs === 'number' &&
      finalCallMs < deadlineMs
    )
  ) {
    throw new Error('runAgent: finalCallMs is a whole number of milliseconds below the deadline');
  }
  const endpoint = { ...options.endpoint };
  const run = startRun(options);
  const loop = new Loop(run, options, endpoint, tools, definitions);
  try {
    return await loop.run();
  } catch (error) {
    if (!loop.ended) run.end('failed');
    throw error;
  }
}

class Loop<F> {
  ended = false;
  readonly #run: Run;
  readonly #options: AgentOptions<F>;
  readonly #endpoint: RunEndpoint;
  readonly #tools: ReadonlyMap<string, Tool>;
  readonly #definitions: readonly ToolDefinition[];
  readonly #transcript: Message[];
  readonly #toolCalls: ToolCallRecord[] = [];
  readonly #repeats = new Map<string, number>();
  #invalid = 0;
  #lastReply: WireReply | null = null;
  /** What normal calls and tools work to: the run's deadline less the final call's slice. */
  readonly #workDeadline: number;

  constructor(
    run: Run,
    options: AgentOptions<F>,
    endpoint: RunEndpoint,
    tools: ReadonlyMap<string, Tool>,
    definitions: readonly ToolDefinition[],
  ) {
    this.#run = run;
    // Fixed at the start, like the budgets, the tool list and the endpoint.
    this.#options = { ...options, system: [...options.system] };
    this.#endpoint = endpoint;
    this.#tools = tools;
    this.#definitions = definitions;
    this.#transcript = [...options.messages];
    const slice = options.finalCallMs ?? Math.min(15_000, Math.floor(run.budget.deadlineMs / 5));
    this.#workDeadline = run.deadlineAt - slice;
  }

  async run(): Promise<AgentResult<F>> {
    for (;;) {
      if (this.#run.cancelled) return this.#finish({ kind: 'cancelled' }, 'not_attempted');
      // What is left of time and turns is kept for the final call.
      if (this.#run.clock.now() >= this.#workDeadline) {
        this.#run.recordHit('deadline');
        return this.#forcedFinish({ kind: 'budget', budget: 'deadline' });
      }
      if (this.#run.turns + 1 >= this.#run.budget.maxTurns) {
        this.#run.recordHit('turns');
        return this.#forcedFinish({ kind: 'budget', budget: 'turns' });
      }
      const messages = this.#messages();
      const result = await this.#run.callModel(this.#spec(false, messages), {
        final: false,
        deadlineAt: this.#workDeadline,
        keepFor: this.#spec(true, messages),
      });
      switch (result.kind) {
        case 'cancelled':
          return this.#finish({ kind: 'cancelled' }, 'not_attempted');
        case 'breaker_open':
          return this.#finish({ kind: 'breaker_open' }, 'not_attempted', 'failed');
        case 'budget':
          return this.#forcedFinish({ kind: 'budget', budget: result.budget });
        case 'failed':
          return this.#finish(
            { kind: 'model_failed', failure: result.failure.kind },
            'not_attempted',
            'failed',
          );
      }
      const reply = this.#take(result.reply);
      const calls = toolCallsOf(reply.content);
      switch (reply.stop.kind) {
        case 'refusal':
          return this.#refusal(reply.stop.category, reply.stop.explanation);
        case 'truncated': {
          this.#refuseUnrun(calls);
          const policy = this.#options.onTruncated?.(reply) ?? 'finisher';
          if (policy === 'answer') return this.#answer(reply, false);
          if (policy === 'forced_finish') return this.#forcedFinish({ kind: 'truncated' });
          return this.#finish({ kind: 'truncated' }, 'not_attempted');
        }
        case 'end_turn': {
          const text = calls.length === 0 && textOf(reply.content).trim() !== '';
          const words = text ? this.#options.sendBack?.(reply, this.#toolCalls) : null;
          return words ? this.#again(reply, words) : this.#answerOrEmpty(reply, calls);
        }
        case 'tool_use': {
          if (calls.length === 0) return this.#answerOrEmpty(reply, calls);
          const stop = await this.#runTools(calls);
          if (this.#run.cancelled) return this.#finish({ kind: 'cancelled' }, 'not_attempted');
          const { reason: _, ...state } = this.#state({ kind: 'finished' });
          if (this.#options.finishTurn?.(state) === true) {
            return this.#finish({ kind: 'finished' }, 'not_attempted');
          }
          if (stop !== null) return this.#forcedFinish(stop);
        }
      }
    }
  }

  /** The messages to send: the transcript through `transformContext`, as a copy either way. */
  #messages(): readonly Message[] {
    // Neither the hook nor an adapter can touch the transcript kept here.
    const hook = this.#options.transformContext;
    return hook ? hook([...this.#transcript]) : [...this.#transcript];
  }

  /**
   * A call on `messages`. The final call offers no tool: `tool_choice: none` with the tools kept
   * where the endpoint is known to accept it, else no tools at all. A transcript that holds tool
   * calls and results with no tools offered is valid on the Messages wire: checked live on
   * 2026-12-08 against `claude-haiku-5-5`, one request each with no `tools` field, with `tools: []`
   * and with tools and `tool_choice: none`, all three 200 with a text answer (n = 1 per shape, one
   * model). Other wires and models are not checked.
   */
  #spec(final: boolean, messages: readonly Message[] = this.#messages()): CallSpec {
    const o = this.#options;
    const choiceNone = this.#endpoint.endpoint.capabilities.supportsToolChoiceNone === 'yes';
    return {
      endpoint: this.#endpoint,
      promptVersion: o.promptVersion,
      system: o.system,
      messages,
      tools: final && !choiceNone ? [] : this.#definitions,
      toolChoice: final && choiceNone ? { type: 'none' } : { type: 'auto' },
      effort: o.effort,
      maxOutputTokens: final ? (o.finalMaxOutputTokens ?? o.maxOutputTokens) : o.maxOutputTokens,
      cachePrefix: o.cachePrefix ?? false,
    };
  }

  /** Appends the reply exactly as it came, opaque parts included. */
  #take(reply: WireReply): WireReply {
    this.#lastReply = reply;
    this.#transcript.push({ role: 'assistant', content: reply.content });
    return reply;
  }

  async #forcedFinish(reason: FinishReason): Promise<AgentResult<F>> {
    this.#run.emit({ type: 'forced_finish', at: this.#run.clock.now(), reason });
    const turns = this.#run.turns;
    // Up to the run's own deadline: the slice kept for it is this call's.
    const result = await this.#run.callModel(this.#spec(true), { final: true });
    switch (result.kind) {
      case 'cancelled':
        return this.#finish({ kind: 'cancelled' }, 'not_attempted');
      case 'budget':
        // Sent and cut at the deadline is a failed call; refused before it was sent, not allowed.
        return this.#finish(reason, this.#run.turns > turns ? 'failed' : 'not_allowed');
      case 'breaker_open':
        // The endpoint is down: the run failed, whatever stopped it before.
        return this.#finish({ kind: 'breaker_open' }, 'not_allowed', 'failed');
      case 'failed':
        return this.#finish(reason, 'failed');
    }
    const reply = this.#take(result.reply);
    const stop = reply.stop.kind;
    if (stop === 'refusal') return this.#finish(reason, 'refused');
    if (stop === 'truncated') return this.#finish(reason, 'truncated');
    if (toolCallsOf(reply.content).length > 0) return this.#finish(reason, 'tool_call');
    if (textOf(reply.content).trim() === '') return this.#finish(reason, 'empty');
    return this.#answer(reply, true);
  }

  #state(reason: FinishReason): FinisherState {
    return {
      reason,
      transcript: this.#transcript,
      toolCalls: this.#toolCalls,
      lastReply: this.#lastReply,
      turns: this.#run.turns,
      budgetHits: this.#run.budgetHits,
    };
  }

  #result(totals: RunTotals, outcome: RunOutcome<F>): AgentResult<F> {
    this.ended = true;
    return {
      ...totals,
      outcome,
      transcript: this.#transcript,
      toolCalls: this.#toolCalls,
      events: this.#run.events,
    };
  }

  #finish(
    reason: FinishReason,
    finalCall: FinalCallOutcome,
    status: 'completed' | 'failed' = 'completed',
  ): AgentResult<F> {
    const output = this.#options.finisher(this.#state(reason));
    const totals = this.#run.end(status, 'finisher');
    return this.#result(totals, { kind: 'finisher', reason, finalCall, output });
  }

  #answer(reply: WireReply, forced: boolean): AgentResult<F> {
    return this.#result(this.#run.end('completed', 'answer'), { kind: 'answer', reply, forced });
  }

  /**
   * A normal call's reply with no tool call to run: the answer, unless it holds no text. An empty
   * reply is no answer, and it ends through the finisher with no final call: the model was just
   * asked and said nothing.
   */
  #answerOrEmpty(reply: WireReply, calls: readonly ToolCallPart[]): AgentResult<F> {
    if (calls.length === 0 && textOf(reply.content).trim() === '') {
      return this.#finish({ kind: 'empty_reply' }, 'not_attempted');
    }
    return this.#answer(reply, false);
  }

  /**
   * One more writing of an answer that was sent back: a call with no tool, under every budget of the
   * run, up to its own deadline (the time and the turn kept for a final call are free: there is none
   * after an answer). What comes of it is the answer when it is whole and holds text; when no budget
   * is left for it, or it fails or comes back as anything else, the first writing stands and the
   * caller, who knows what is wrong with it, has it.
   */
  async #again(first: WireReply, words: string): Promise<AgentResult<F>> {
    this.#transcript.push({ role: 'user', content: [{ type: 'text', text: words }] });
    const result = await this.#run.callModel(this.#spec(true), { final: false });
    if (result.kind === 'cancelled') return this.#finish({ kind: 'cancelled' }, 'not_attempted');
    if (result.kind !== 'reply') return this.#answer(first, false);
    const { stop, content } = this.#take(result.reply);
    const whole = stop.kind === 'end_turn' && toolCallsOf(content).length === 0;
    return this.#answer(whole && textOf(content).trim() !== '' ? result.reply : first, false);
  }

  #refusal(category: string | null, explanation: string | null): AgentResult<F> {
    const output = this.#options.finisher(this.#state({ kind: 'refusal' }));
    const totals = this.#run.end('completed', 'refusal');
    return this.#result(totals, { kind: 'refusal', category, explanation, output });
  }

  /** Ends a tool step: emits its event and returns its record. */
  #record(
    index: number,
    call: ToolCallPart,
    result: ToolResult,
    r: Refusal | null,
    executed: boolean,
    startedAt: number,
  ) {
    this.#run.emit({
      type: 'tool_call',
      index,
      startedAt,
      endedAt: this.#run.clock.now(),
      callId: call.id,
      name: call.name,
      rawArguments: call.rawArguments,
      executed,
      refusal: r,
      content: result.content,
      isError: result.isError,
    });
    return {
      callId: call.id,
      name: call.name,
      arguments: call.argumentsParsed ? call.arguments : null,
      rawArguments: call.rawArguments,
      executed,
      refusal: r,
      content: result.content,
      isError: result.isError,
    } satisfies ToolCallRecord;
  }

  #refused(index: number, call: ToolCallPart, r: Refusal): ToolCallRecord {
    const at = this.#run.clock.now();
    this.#run.emit({ type: 'step_started', at, index, operation: 'execute_tool' });
    return this.#record(index, call, { content: refusalContent(r), isError: true }, r, false, at);
  }

  /** Answers the tool calls of a cut reply without running them, so the transcript stays whole. */
  #refuseUnrun(calls: readonly ToolCallPart[]): void {
    const hint = 'Make fewer or shorter tool calls in one reply.';
    const records = calls.map((call) => {
      const saw = `a reply cut short before its call to ${call.name} was complete`;
      return this.#refused(this.#run.nextStepIndex(), call, refusal('reply_truncated', saw, hint));
    });
    this.#append(records);
  }

  #append(records: readonly ToolCallRecord[]): void {
    for (const r of records) {
      this.#toolCalls.push(r);
      this.#transcript.push({
        role: 'tool_result',
        callId: r.callId,
        name: r.name,
        content: r.content,
        isError: r.isError,
      });
    }
  }

  /** Checks every call, runs the valid ones, appends all results in call order. */
  async #runTools(calls: readonly ToolCallPart[]): Promise<FinishReason | null> {
    const records: ToolCallRecord[] = [];
    const planned: Planned[] = [];
    let repeated = false;
    calls.forEach((call, position) => {
      const index = this.#run.nextStepIndex();
      const verdict = checkCall(call, this.#tools, this.#options.beforeToolCall);
      if (!verdict.ok) {
        this.#invalid += 1;
        records[position] = this.#refused(index, call, verdict.refusal);
        return;
      }
      const key = repeatKey(call);
      const seen = (this.#repeats.get(key) ?? 0) + 1;
      this.#repeats.set(key, seen);
      if (seen >= REPEAT_CAP) {
        repeated = true;
        const saw = `a call to ${call.name} with the same arguments as two earlier calls`;
        const hint = 'Use the results you already have, or call with different arguments.';
        records[position] = this.#refused(index, call, refusal('repeated_call', saw, hint));
        return;
      }
      planned.push({ index, position, call, tool: verdict.tool, args: verdict.args });
    });
    // Consecutive parallel tools run together; a sequential tool runs alone.
    const groups: Planned[][] = [];
    for (const p of planned) {
      const last = groups.at(-1);
      const lastSequential = last?.[0]?.tool.sequential === true;
      if (last !== undefined && !p.tool.sequential && !lastSequential) last.push(p);
      else groups.push([p]);
    }
    for (const group of groups) {
      const done = await Promise.all(group.map((p) => this.#execute(p)));
      group.forEach((p, i) => {
        records[p.position] = done[i] as ToolCallRecord;
      });
    }
    this.#append(records);
    if (this.#invalid >= INVALID_CALL_CAP) return { kind: 'invalid_calls' };
    if (repeated) return { kind: 'repeated_call' };
    return null;
  }

  /**
   * Runs one tool against the run's cancel and the deadline tools work to; never throws. What it
   * returns or throws is scrubbed of the endpoint's key before the model, an event or the record
   * sees it (a tool that makes model calls of its own may carry the same key).
   */
  async #execute(p: Planned): Promise<ToolCallRecord> {
    const run = this.#run;
    const startedAt = run.clock.now();
    run.emit({ type: 'step_started', at: startedAt, index: p.index, operation: 'execute_tool' });
    if (run.cancelled) return this.#record(p.index, p.call, CANCELLED, null, false, startedAt);
    const timeLeftMs = Math.max(0, this.#workDeadline - run.clock.now());
    if (timeLeftMs <= 0) return this.#record(p.index, p.call, DEADLINE, null, false, startedAt);
    const controller = new AbortController();
    const stopWaiting = new AbortController();
    let onAbort = () => {};
    const cancelled = new Promise<ToolResult>((resolve) => {
      onAbort = () => {
        controller.abort(run.signal.reason);
        resolve(CANCELLED);
      };
      run.signal.addEventListener('abort', onAbort, { once: true });
    });
    const deadline = run.clock.sleep(timeLeftMs, stopWaiting.signal).then(() => {
      if (stopWaiting.signal.aborted) return CANCELLED;
      controller.abort(new Error('deadline'));
      return DEADLINE;
    });
    const key = this.#endpoint.endpoint.key;
    const failed = (message: string): ToolResult => ({
      // Scrubbed before it is cut, so a cut cannot leave part of the key behind.
      content: errorContent('tool_failed', cutText(message, 500, key)),
      isError: true,
    });
    const work = Promise.resolve()
      .then(() =>
        p.tool.execute(p.args, { signal: controller.signal, timeLeftMs, callId: p.call.id }),
      )
      .then(
        (out) => toolResult(out) ?? failed(`the tool ${p.call.name} returned no text result`),
        (error: unknown) => failed(errorText(error)),
      );
    const result = await Promise.race([work, cancelled, deadline]);
    stopWaiting.abort();
    run.signal.removeEventListener('abort', onAbort);
    const content = key === null ? result.content : key.scrub(result.content);
    return this.#record(p.index, p.call, { ...result, content }, null, true, startedAt);
  }
}
