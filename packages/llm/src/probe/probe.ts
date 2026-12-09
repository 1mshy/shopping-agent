// The capability probe (S§5.7): seven steps that fill one EndpointCapabilities record for an
// endpoint on either wire. Every flag is measured: a step that fails, times out or gets an answer
// it cannot read leaves its flags `unknown` and the probe goes on. The probe as a whole fails only
// when the endpoint cannot be reached or authenticated at all, and says which. Each step records
// what it asked and what it saw, so the UI can show why a flag has its value.
//
// Bounds: one overall deadline (60 s by default) and a per-step limit (20 s), the caller's
// AbortSignal honoured between and inside steps, a small output cap on every request
// (PROBE_CAPS), and at most PROBE_WORST_CASE requests and tokens per probe.
import {
  EndpointCapabilities,
  type EndpointPrices,
  type LlmWire,
  UNKNOWN_CAPABILITIES,
} from '@agentic-dasher/shared';
import { MessagesAdapter } from '../anthropic/adapter.ts';
import { ChatCompletionsAdapter } from '../chat-completions/adapter.ts';
import { chatCompletionsBaseUrlProblem } from '../chat-completions/request.ts';
import type { EndpointKey } from '../seam/key.ts';
import { messagesSteps } from './anthropic.ts';
import { chatCompletionsSteps } from './chat-completions.ts';
import { type PrefillSource, prefillFromCatalogues } from './prefill.ts';
import {
  type ProbeExchange,
  type ProbeFetch,
  ProbeRun,
  type ProbeSpend,
  type ProbeStepOutcome,
  type ProbeStepStatus,
} from './run.ts';

export const PROBE_DEADLINE_MS = 60_000;
export const PROBE_STEP_MS = 20_000;

/**
 * The most one probe can send and spend, per wire: every request it can make (retries of a refused
 * field included), the sum of their output caps, and the input those prompts cost on Claude Haiku
 * 5.5 as recorded in evals/wire (other tokenizers differ). Step 7's two requests carry 3,628
 * prefix tokens each; on Haiku 5.5 prices the recorded pair cost $0.000497 (17 input + 3,628
 * cache-write + 4 output, then 16 input + 3,628 cache-read + 3 output).
 */
export const PROBE_WORST_CASE = {
  chat_completions: { requests: 19, outputTokens: 1216, inputTokens: 11_500 },
  anthropic_messages: { requests: 11, outputTokens: 720, inputTokens: 9_700 },
} as const;

export interface ProbeOptions {
  readonly wire: LlmWire;
  readonly baseUrl: string;
  readonly model: string;
  readonly key: EndpointKey | null;
  readonly signal?: AbortSignal;
  /** The whole probe's deadline in ms; PROBE_DEADLINE_MS by default. */
  readonly deadlineMs?: number;
  /** Each step's limit in ms; PROBE_STEP_MS by default. */
  readonly stepMs?: number;
  /** The prefill from public model lists (owner decision 6): on unless false. */
  readonly prefill?: boolean;
  /** The prefill's own limit in ms; PREFILL_MS (5 s) by default. */
  readonly prefillMs?: number;
  /** The endpoint's transport (tests replay through it); the global fetch by default. */
  readonly fetch?: ProbeFetch;
  /** The prefill's transport, which never carries a key; the global fetch by default. */
  readonly prefillFetch?: ProbeFetch;
}

/** Where a figure came from: the endpoint itself, or a prefill from a public model list. */
export type FigureSource = 'endpoint' | PrefillSource;

export type ProbeResult =
  | {
      readonly ok: true;
      readonly capabilities: EndpointCapabilities;
      /** Prices in the ledger's form, from the endpoint (OpenRouter's record) or a prefill. */
      readonly prices: EndpointPrices | null;
      readonly sources: {
        readonly contextLength: FigureSource | null;
        readonly maxOutputTokens: FigureSource | null;
        readonly prices: FigureSource | null;
      };
      readonly steps: readonly ProbeStepOutcome[];
      readonly prefill: readonly ProbeExchange[];
      readonly spend: ProbeSpend;
    }
  | {
      readonly ok: false;
      /** `refused`: the base URL or wire cannot be probed; nothing was sent. */
      readonly reason: 'unreachable' | 'unauthenticated' | 'refused' | 'aborted';
      readonly message: string;
      readonly steps: readonly ProbeStepOutcome[];
      readonly spend: ProbeSpend;
    };

function statusOf(flags: Partial<EndpointCapabilities>): ProbeStepStatus {
  const values = Object.values(flags);
  const settled = values.filter((v) => v !== 'unknown' && v !== null).length;
  return settled === values.length ? 'done' : settled === 0 ? 'failed' : 'partial';
}

export async function probeEndpoint(options: ProbeOptions): Promise<ProbeResult> {
  const end = Date.now() + (options.deadlineMs ?? PROBE_DEADLINE_MS);
  const caller = options.signal ?? new AbortController().signal;
  const run = new ProbeRun(options.key, caller, end);
  let prefillRequests = 0;
  const spend = (): ProbeSpend => ({
    requests: run.requests,
    prefillRequests,
    usage: { ...run.usage },
  });
  const steps: ProbeStepOutcome[] = [];
  const fail = (
    reason: 'unreachable' | 'unauthenticated' | 'refused' | 'aborted',
    message: string,
  ) => ({ ok: false, reason, message, steps, spend: spend() }) as const;

  const problem =
    options.wire === 'responses'
      ? 'the probe has no Responses wire yet'
      : options.wire === 'chat_completions'
        ? chatCompletionsBaseUrlProblem(options.baseUrl)
        : null;
  if (problem !== null) return fail('refused', problem);

  const target = { baseUrl: options.baseUrl, model: options.model, key: options.key };
  const found: { prices: EndpointPrices | null } = { prices: null };
  const transport = run.counted(options.fetch ?? ((input, init) => globalThis.fetch(input, init)));
  const wire =
    options.wire === 'anthropic_messages'
      ? messagesSteps(run, new MessagesAdapter({ fetch: transport }), target)
      : chatCompletionsSteps(run, new ChatCompletionsAdapter({ fetch: transport }), target, found);

  // The prefill touches only public lists, so it runs beside the steps, under its own limit.
  const prefillStop = new AbortController();
  const stopPrefill = () => prefillStop.abort();
  caller.addEventListener('abort', stopPrefill, { once: true });
  const prefill =
    options.prefill === false
      ? null
      : prefillFromCatalogues(
          { wire: options.wire, baseUrl: options.baseUrl, model: options.model },
          {
            fetch: options.prefillFetch ?? ((input, init) => globalThis.fetch(input, init)),
            signal: prefillStop.signal,
            ...(options.prefillMs === undefined ? {} : { ms: options.prefillMs }),
          },
        );
  try {
    let caps: EndpointCapabilities = { ...UNKNOWN_CAPABILITIES };
    for (const [i, step] of wire.steps.entries()) {
      if (caller.aborted || run.stop !== null) break;
      if (Date.now() >= end) {
        steps.push({
          step: i + 1,
          name: step.name,
          status: 'skipped',
          exchanges: [],
          flags: {},
          note: 'the probe deadline had passed',
        });
        continue;
      }
      run.startStep(options.stepMs ?? PROBE_STEP_MS);
      const result = await step.run(caps);
      caps = { ...caps, ...result.flags };
      steps.push({
        step: i + 1,
        name: step.name,
        status: statusOf(result.flags),
        exchanges: run.takeExchanges(),
        flags: result.flags,
        note: result.note ?? null,
      });
    }
    if (caller.aborted || run.stop !== null) {
      prefillStop.abort();
      prefillRequests = (await prefill?.catch(() => null))?.requests ?? 0;
      return caller.aborted
        ? fail('aborted', 'the probe was cancelled')
        : fail(run.stop?.reason ?? 'unreachable', run.stop?.message ?? '');
    }

    const late = wire.finish();
    caps = { ...caps, ...late };
    const second = steps[1];
    if (second !== undefined && second.status !== 'skipped') {
      const flags = { ...second.flags, ...late };
      steps[1] = { ...second, flags, status: statusOf(flags) };
    }
    const sources = {
      contextLength: caps.contextLength === null ? null : ('endpoint' as FigureSource),
      maxOutputTokens: caps.maxOutputTokens === null ? null : ('endpoint' as FigureSource),
      prices: found.prices === null ? null : ('endpoint' as FigureSource),
    };
    let prices = found.prices;
    const pre = prefill === null ? null : await prefill;
    prefillRequests = pre?.requests ?? 0;
    const p = pre?.prefill ?? null;
    // What the endpoint reported wins; a prefilled figure only fills a gap, and says so.
    if (p !== null && caps.contextLength === null && p.contextLength !== null) {
      caps = { ...caps, contextLength: p.contextLength };
      sources.contextLength = p.source;
    }
    if (p !== null && caps.maxOutputTokens === null && p.maxOutputTokens !== null) {
      caps = { ...caps, maxOutputTokens: p.maxOutputTokens };
      sources.maxOutputTokens = p.source;
    }
    if (p !== null && prices === null && p.prices !== null) {
      prices = p.prices;
      sources.prices = p.source;
    }
    return {
      ok: true,
      capabilities: EndpointCapabilities.parse(caps),
      prices,
      sources,
      steps,
      prefill: pre?.exchanges ?? [],
      spend: spend(),
    };
  } finally {
    caller.removeEventListener('abort', stopPrefill);
    prefillStop.abort();
    await prefill?.catch(() => {});
  }
}
