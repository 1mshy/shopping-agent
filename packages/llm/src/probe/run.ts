// What one probe run shares between its steps (S§5.7 "Capability probe"): the deadlines, the
// caller's signal, the record of every exchange (what was asked, what was seen, scrubbed of the
// key and capped), the spend, and the verdict that ends a probe early (the endpoint cannot be
// reached or authenticated at all).
import type { EndpointCapabilities } from '@agentic-dasher/shared';
import type { WireFailure, WireFailureKind } from '../seam/failure.ts';
import type { EndpointKey } from '../seam/key.ts';
import type { JsonValue, Usage, WireReply } from '../seam/seam.ts';

export type ProbeFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** One request of a step, as the UI shows why a flag has its value. */
export interface ProbeExchange {
  /** What was asked, in words: the method, the path and the fields that matter. */
  readonly asked: string;
  /** The HTTP status of the answer; null when none came (refused connection, timeout, abort). */
  readonly status: number | null;
  /** `reply`, or the kind of the failure. */
  readonly outcome: 'reply' | WireFailureKind;
  /** The fields that decided the flags. */
  readonly seen: { readonly [field: string]: JsonValue };
  /** The provider's or the adapter's message, scrubbed of the key and capped. */
  readonly message: string | null;
}

export type ProbeStepStatus = 'done' | 'partial' | 'failed' | 'skipped';

export interface ProbeStepOutcome {
  readonly step: number;
  readonly name: string;
  /** `done`: every flag the step owns is settled; `failed`: none; `skipped`: not run (deadline). */
  readonly status: ProbeStepStatus;
  readonly exchanges: readonly ProbeExchange[];
  /** Every flag the step owns, as it left it (`unknown` and null included). */
  readonly flags: Partial<EndpointCapabilities>;
  readonly note: string | null;
}

export interface ProbeSpend {
  /** HTTP requests sent to the endpoint, side doors included. */
  readonly requests: number;
  /** HTTP requests sent to the public model lists for the prefill (no key, ever). */
  readonly prefillRequests: number;
  /** Sums of what the replies and failures reported (normalised: input includes cached tokens). */
  readonly usage: { readonly [K in keyof Usage]: number };
}

export type Outcome =
  | { readonly ok: true; readonly reply: WireReply }
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly failure: WireFailure };

export type ProbeStop = {
  readonly reason: 'unreachable' | 'unauthenticated';
  readonly message: string;
};

/** The longest provider or adapter message an exchange keeps. */
const MAX_KEPT = 300;

/** At most MAX_KEPT code units, never cut inside a surrogate pair, and well-formed. */
export function capped(text: string): string {
  const last = text.charCodeAt(MAX_KEPT - 1);
  const n = last >= 0xd800 && last <= 0xdbff ? MAX_KEPT - 1 : MAX_KEPT;
  return (text.length <= MAX_KEPT ? text : text.slice(0, n)).toWellFormed();
}

export class ProbeRun {
  readonly #key: EndpointKey | null;
  readonly end: number;
  readonly signal: AbortSignal;
  #stepEnd = 0;
  #exchanges: ProbeExchange[] = [];
  #status: number | null = null;
  #answered = false;
  requests = 0;
  readonly usage = {
    'gen_ai.usage.input_tokens': 0,
    'gen_ai.usage.cache_read.input_tokens': 0,
    'gen_ai.usage.cache_write.input_tokens': 0,
    'gen_ai.usage.output_tokens': 0,
    'gen_ai.usage.reasoning.output_tokens': 0,
  };
  stop: ProbeStop | null = null;

  constructor(key: EndpointKey | null, signal: AbortSignal, end: number) {
    this.#key = key;
    this.signal = signal;
    this.end = end;
  }

  /** The endpoint's fetch, counted, with each answer's status kept for the exchange it ends. */
  counted(base: ProbeFetch): ProbeFetch {
    return async (input, init) => {
      this.requests += 1;
      this.#status = null;
      const response = await base(input, init);
      this.#status = response.status;
      this.#answered = true;
      return response;
    };
  }

  /** Starts a step: its own limit, never past the probe's deadline. */
  startStep(ms: number): void {
    this.#stepEnd = Math.min(Date.now() + ms, this.end);
    this.#exchanges = [];
  }

  takeExchanges(): ProbeExchange[] {
    return this.#exchanges;
  }

  /** The signal and deadline of the next request of the current step. */
  limits(): { signal: AbortSignal; deadlineAt: number } {
    return { signal: this.signal, deadlineAt: this.#stepEnd };
  }

  /** Text as an exchange keeps it: scrubbed of the key, then `capped`. */
  keep(text: string | null): string | null {
    if (text === null) return null;
    const head = text.slice(0, MAX_KEPT + (this.#key === null ? 0 : this.#key.reveal().length));
    return capped(this.#key === null ? head : this.#key.scrub(head));
  }

  /**
   * Records one exchange. `primary` marks the request whose failure ends the probe: an `auth`
   * failure (the key is refused, or missing where the wire needs one), or a refused connection
   * when no request of the probe has had any answer.
   */
  note(
    asked: string,
    result: Outcome,
    seen: Record<string, JsonValue> = {},
    primary = false,
  ): void {
    const usage = result.ok
      ? 'reply' in result
        ? result.reply.usage
        : null
      : result.failure.usage;
    if (usage !== null) {
      for (const k of Object.keys(this.usage) as (keyof Usage)[]) this.usage[k] += usage[k] ?? 0;
    }
    const failure = result.ok ? null : result.failure;
    this.#exchanges.push({
      asked,
      status: failure?.status ?? this.#status,
      outcome: failure === null ? 'reply' : failure.kind,
      seen:
        failure === null
          ? seen
          : { ...seen, providerErrorType: this.keep(failure.providerErrorType) },
      message: this.keep(failure?.message ?? null),
    });
    this.#status = null;
    if (!primary || failure === null || this.stop !== null) return;
    const said = this.keep(failure.message) ?? failure.kind;
    if (failure.kind === 'auth') this.stop = { reason: 'unauthenticated', message: said };
    else if (failure.kind === 'network' && !this.#answered) {
      this.stop = { reason: 'unreachable', message: said };
    }
  }
}
