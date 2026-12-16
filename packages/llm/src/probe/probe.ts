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
  EndpointBaseUrl,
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
import { type Halt, NO_BASELINE } from './common.ts';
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
 *
 * PR 72's second review raised them (19 → 20 and 11 → 12 requests; 1,216 → 1,360 and 720 → 1,120
 * output tokens): step 2's baseline search asks one more request on each wire (Chat Completions: not
 * streamed first, then `stream_options`; Messages: no effort first, then the effort), step 3 asks
 * the two-price question under a cap of 256 (two calls cost 148 on Haiku 5.5), and the Messages
 * forced choice is sent with adaptive thinking under a cap of 512. The input figures are estimates
 * from those additions (a count request, a second tool result, the enum), not recorded.
 */
export const PROBE_WORST_CASE = {
  chat_completions: { requests: 20, outputTokens: 1360, inputTokens: 12_000 },
  anthropic_messages: { requests: 12, outputTokens: 1120, inputTokens: 9_800 },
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

/**
 * Why a probe failed as a whole. Nothing was sent for `invalid_base_url` (the base URL is not one the
 * probe takes) or for `refused` when the wire cannot be probed. From step 2's first chat request:
 * `unreachable` (it could not connect), `unauthenticated` (401, 403, or no key where the wire needs
 * one); and when no baseline was accepted (S§5.7), from that request's answer: `not_found` (404:
 * the chat path or the model does not exist at this base URL), `refused` (another 4xx, the status in
 * the message), `unavailable` (a 5xx, a 429, a timeout: worth trying again). `aborted`: the caller's
 * signal.
 */
export type ProbeFailureReason =
  | 'unreachable'
  | 'unauthenticated'
  | 'refused'
  | 'invalid_base_url'
  | 'not_found'
  | 'unavailable'
  | 'aborted';

/**
 * Why a base URL cannot be probed, or null; the same check on both wires, before any request: no
 * whitespace, control character or backslash anywhere; it parses; http or https; no user-info,
 * query or fragment; and in its path, as written, no `.` or `..` segment (`%2e` included) and no
 * empty segment (a single trailing slash is allowed). The endpoint service should run it on save.
 */
export function probeBaseUrlProblem(baseUrl: string): string | null {
  if (/[\s\p{Cc}\\]/u.test(baseUrl)) {
    return 'the base URL holds whitespace, a control character or a backslash';
  }
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return 'the base URL is not a URL';
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return 'the base URL is not http(s)';
  if (url.username !== '' || url.password !== '') return 'the base URL carries user-info';
  if (baseUrl.includes('?') || baseUrl.includes('#')) {
    return 'the base URL carries a query or fragment';
  }
  const path = /^[a-z][a-z0-9+.-]*:\/\/[^/]*(\/.*)?$/i.exec(baseUrl)?.[1] ?? '';
  const segments = path.replace(/\/$/, '').split('/').slice(1);
  if (segments.some((s) => s === '')) return 'the base URL path has an empty segment';
  if (segments.some((s) => /^(?:\.|%2e){1,2}$/i.test(s))) {
    return 'the base URL path has a . or .. segment';
  }
  return null;
}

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
      /**
       * `refused`: the wire cannot be probed; `invalid_base_url`: the base URL is not one the
       * endpoint record takes (user-info, a query or a fragment) or the wire refuses it. Nothing was
       * sent for either.
       */
      readonly reason: ProbeFailureReason;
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
  const fail = (reason: ProbeFailureReason, message: string) =>
    ({ ok: false, reason, message, steps, spend: spend() }) as const;

  if (options.wire === 'responses') return fail('refused', 'the probe has no Responses wire yet');
  // The base URL is checked here too, whatever the caller checked: the record's form on both
  // wires, and the Chat Completions wire's own refusals.
  const shape = probeBaseUrlProblem(options.baseUrl);
  if (shape !== null) return fail('invalid_base_url', shape);
  if (!EndpointBaseUrl.safeParse(options.baseUrl).success) {
    return fail(
      'invalid_base_url',
      'the base URL must be http(s) with no user-info, query or fragment',
    );
  }
  const problem =
    options.wire === 'chat_completions' ? chatCompletionsBaseUrlProblem(options.baseUrl) : null;
  if (problem !== null) return fail('invalid_base_url', problem);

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
    let halted: Halt | null = null;
    for (const [i, step] of wire.steps.entries()) {
      if (caller.aborted || run.stop !== null) break;
      if (halted !== null || Date.now() >= end) {
        steps.push({
          step: i + 1,
          name: step.name,
          status: 'skipped',
          exchanges: [],
          flags: {},
          note: halted === null ? 'the probe deadline had passed' : NO_BASELINE,
        });
        continue;
      }
      run.startStep(options.stepMs ?? PROBE_STEP_MS);
      const result = await step.run(caps);
      caps = { ...caps, ...result.flags };
      halted = result.halt ?? null;
      steps.push({
        step: i + 1,
        name: step.name,
        status: statusOf(result.flags),
        exchanges: run.takeExchanges(),
        flags: result.flags,
        note: result.note ?? null,
      });
    }
    if (caller.aborted || run.stop !== null || halted !== null) {
      prefillStop.abort();
      prefillRequests = (await prefill?.catch(() => null))?.requests ?? 0;
      if (caller.aborted) return fail('aborted', 'the probe was cancelled');
      if (run.stop !== null) return fail(run.stop.reason, run.stop.message);
      // No accepted baseline: the probe has failed, its steps and exchanges returned with it.
      return fail(halted?.reason ?? 'unavailable', halted?.message ?? NO_BASELINE);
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
