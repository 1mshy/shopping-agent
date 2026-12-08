// Compile-time checks for the WireAdapter seam (checked by `tsc` only). A caller above the seam
// builds a request and reads a reply with the neutral types alone: nothing here imports or names
// a provider, and the wire an endpoint speaks is a value it never branches on.
import type { RunStep } from '@agentic-dasher/shared';
import {
  type JsonObject,
  type StopOutcome,
  textOf,
  toolCallsOf,
  type Usage,
  type WireAdapter,
  type WireEndpoint,
  type WireFailureKind,
  type WireRequest,
} from '../src/index.ts';

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Expect<T extends true> = T;

// Usage has exactly the run step's usage attributes, so a reply's usage spreads into a RunStep.
type ChatStep = Extract<RunStep, { 'gen_ai.operation.name': 'chat' }>;
export type _UsageKeys = Expect<
  Equal<keyof Usage, Extract<keyof ChatStep, `gen_ai.usage.${string}`>>
>;

export type _StopKinds = Expect<
  Equal<StopOutcome['kind'], 'end_turn' | 'tool_use' | 'truncated' | 'refusal'>
>;

/** What the judge (S§5.4 tier 3) does with a call: build, send, read the stop outcome first. */
export async function judgeOnce(
  adapter: WireAdapter,
  endpoint: WireEndpoint,
  schema: JsonObject,
  listings: string,
  signal: AbortSignal,
  deadlineAt: number,
): Promise<string | WireFailureKind> {
  const request: WireRequest = {
    system: [{ text: 'Rules for judging listings.' }, { text: 'Prompt version judge-3.' }],
    messages: [{ role: 'user', content: [{ type: 'text', text: listings }] }],
    tools: [],
    toolChoice: { type: 'none' },
    output: { rung: 'json_schema', name: 'judge_batch', schema },
    effort: 'medium',
    maxOutputTokens: 2048,
    cachePrefix: true,
    signal,
    deadlineAt,
  };
  const result = await adapter.call(endpoint, request);
  if (!result.ok) return result.failure.kind;
  const { stop, content } = result.reply;
  switch (stop.kind) {
    case 'end_turn':
      return textOf(content);
    case 'tool_use':
      return toolCallsOf(content)
        .map((c) => (c.argumentsParsed ? JSON.stringify(c.arguments) : c.rawArguments))
        .join('\n');
    case 'truncated':
      return `truncated at ${stop.limit}`;
    case 'refusal':
      return `refused: ${stop.category ?? 'no category'}`;
  }
}

// A stop outcome left unhandled does not compile (noImplicitReturns, strict).
// @ts-expect-error the refusal case is missing, so the function can end without a return
export function partial(stop: StopOutcome): string {
  switch (stop.kind) {
    case 'end_turn':
      return 'done';
    case 'tool_use':
      return 'tools';
    case 'truncated':
      return 'cut';
  }
}

export function noSamplingParameter(signal: AbortSignal): WireRequest {
  return {
    system: [],
    messages: [],
    tools: [],
    toolChoice: { type: 'auto' },
    output: null,
    effort: 'low',
    maxOutputTokens: 16,
    cachePrefix: false,
    signal,
    deadlineAt: 0,
    // @ts-expect-error there is no sampling parameter on the neutral request (S§5.7)
    temperature: 0,
  };
}

// @ts-expect-error the output cap is required (S§2.6)
export const noOutputCap: WireRequest = {
  system: [],
  messages: [],
  tools: [],
  toolChoice: { type: 'auto' },
  output: null,
  effort: 'low',
  cachePrefix: false,
  signal: new AbortController().signal,
  deadlineAt: 0,
};

export function opaqueStaysOpaque(content: WireRequest['messages'][number]): unknown {
  if (content.role !== 'assistant') return null;
  for (const part of content.content) {
    if (part.type === 'opaque') {
      // @ts-expect-error nothing above the seam reads inside an opaque part
      return part.data.signature;
    }
  }
  return null;
}

export function argumentsNeedTheFlag(content: WireRequest['messages'][number]): unknown {
  if (content.role !== 'assistant') return null;
  const [call] = toolCallsOf(content.content);
  if (call === undefined) return null;
  // @ts-expect-error arguments may be null until argumentsParsed is checked
  const store = call.arguments.store;
  return call.argumentsParsed ? call.arguments.store : store;
}
