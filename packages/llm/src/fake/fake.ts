// A scripted WireAdapter for tests above the seam (the harness, the structured-output ladder, the
// search pipeline). It answers each call with the next scripted reply or failure, records every
// request, and can wait first, honouring the AbortSignal and the deadline as a real adapter does.
// Exported from `@agentic-dasher/llm/testing`, never from the main entry.
import type { LlmWire } from '@agentic-dasher/shared';
import type { WireFailure } from '../seam/failure.ts';
import { wireFailure } from '../seam/failure.ts';
import {
  type AssistantPart,
  type StopOutcome,
  toolCallsOf,
  type WireAdapter,
  type WireEndpoint,
  type WireReply,
  type WireRequest,
  type WireResult,
} from '../seam/seam.ts';

export type FakeStep =
  | { readonly reply: WireReply; readonly delayMs?: number }
  | { readonly failure: WireFailure; readonly delayMs?: number };

export interface FakeCall {
  readonly endpoint: WireEndpoint;
  /** The request as it was when the call was made: its arrays are copies. */
  readonly request: WireRequest;
}

type Waited = 'done' | 'aborted' | 'timeout';

/** setTimeout's largest delay; a longer one would fire at once (Node clamps it to 1 ms). */
const MAX_TIMER_MS = 2 ** 31 - 1;

function wait(ms: number, signal: AbortSignal, deadlineAt: number): Promise<Waited> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve('aborted');
    if (deadlineAt - Date.now() <= 0) return resolve('timeout');
    const timesOut = deadlineAt < Date.now() + ms;
    const until = Math.min(Date.now() + ms, deadlineAt);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => {
      clearTimeout(timer);
      resolve('aborted');
    };
    const arm = () => {
      const left = until - Date.now();
      if (left > 0) {
        timer = setTimeout(arm, Math.min(left, MAX_TIMER_MS));
        return;
      }
      signal.removeEventListener('abort', onAbort);
      resolve(timesOut ? 'timeout' : 'done');
    };
    signal.addEventListener('abort', onAbort, { once: true });
    arm();
  });
}

export class FakeAdapter implements WireAdapter {
  readonly wire: LlmWire;
  /** Every call received, in order, failed ones included. */
  readonly calls: FakeCall[] = [];
  readonly #script: FakeStep[];

  constructor(script: readonly FakeStep[] = [], wire: LlmWire = 'chat_completions') {
    this.#script = [...script];
    this.wire = wire;
  }

  push(...steps: readonly FakeStep[]): void {
    this.#script.push(...steps);
  }

  /** Scripted steps not yet used. */
  get remaining(): number {
    return this.#script.length;
  }

  /**
   * The next scripted step. An aborted signal or a passed deadline ends the call as `aborted` or
   * `timeout` with no usage, as on a real wire, and uses up the step. A call past the end of the
   * script, or with a deadline that is not a finite instant, rejects: that is a bug in the test,
   * not a wire failure.
   */
  async call(endpoint: WireEndpoint, request: WireRequest): Promise<WireResult> {
    if (!Number.isFinite(request.deadlineAt)) {
      throw new Error('FakeAdapter: the request deadline is not a finite instant');
    }
    this.calls.push({
      endpoint,
      request: {
        ...request,
        system: [...request.system],
        messages: [...request.messages],
        tools: [...request.tools],
      },
    });
    const step = this.#script.shift();
    if (step === undefined) {
      throw new Error(`FakeAdapter: no scripted step for call ${this.calls.length}`);
    }
    const waited = await wait(step.delayMs ?? 0, request.signal, request.deadlineAt);
    if (waited !== 'done') return { ok: false, failure: wireFailure(waited) };
    return 'reply' in step ? { ok: true, reply: step.reply } : { ok: false, failure: step.failure };
  }
}

/**
 * A reply for a script: `end_turn`, or `tool_use` when the content holds a tool call, with usage
 * of 100 input and 20 output tokens unless overridden. Its finish reasons are its stop outcome's
 * kind, also for an overridden `stop`, unless `finishReasons` is given too.
 */
export function fakeReply(
  content: readonly AssistantPart[] | string,
  overrides: Partial<WireReply> = {},
): WireReply {
  const parts: readonly AssistantPart[] =
    typeof content === 'string' ? [{ type: 'text', text: content }] : content;
  const stop: StopOutcome = overrides.stop ?? {
    kind: toolCallsOf(parts).length > 0 ? 'tool_use' : 'end_turn',
  };
  return {
    stop,
    content: parts,
    usage: {
      'gen_ai.usage.input_tokens': 100,
      'gen_ai.usage.cache_read.input_tokens': 0,
      'gen_ai.usage.cache_write.input_tokens': 0,
      'gen_ai.usage.output_tokens': 20,
      'gen_ai.usage.reasoning.output_tokens': 0,
    },
    providerCost: null,
    responseId: 'fake-response',
    responseModel: 'fake-model',
    finishReasons: [stop.kind],
    requestId: 'fake-request',
    timing: { durationMs: 0, firstTokenMs: 0, outputTokensPerSecond: null },
    ...overrides,
  };
}
