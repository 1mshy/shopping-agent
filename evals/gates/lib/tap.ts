// The endpoint service's transport (its own injection point) with a record of each model request as
// it left this process and of what the wire answered: the body, never a header; when the headers
// came; the usage, the stop reason and whether a thinking block came, read from the event stream as
// it passes. The reply's words are not kept here. Each request is booked in the ledger before it
// leaves. A drill can hear a request leave and its first bytes come back, which is what a cancel
// trial is triggered by, and reads when a request ended and which side cut it, which is what one is
// held to.
import { BlockList, isIP, isIPv6 } from 'node:net';
import { CARD, handCost, type Ledger, type WireUsage, worstCost } from './ledger.ts';

export type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** What a request is for, read from its body: the schema it asks for, or its tools. */
export type Asks = 'interpret' | 'judge' | 'chat' | 'other';

/**
 * Which side ended a request that was cut: this one (its own signal, or its reader stopped) or the
 * other (the connection broke, or the server ended the reply early). `unknown`: this side's signal
 * had fired, and what the request ended with is not that signal's.
 */
export type CutBy = 'this_side' | 'other_side' | 'unknown';

/**
 * Whole microseconds of a clock that is never set back, for what lies between two moments of one
 * process. It says nothing of the time of day.
 */
export const clockUs = (): number => Math.round(performance.now() * 1_000);

export interface WireCall {
  /** The unit of the drill it was sent in; `setup` is an endpoint's probe. */
  readonly unit: string;
  readonly asks: Asks;
  /** Where it was sent: host and path (`addressOf`). */
  readonly address: string;
  readonly body: unknown;
  readonly sentAt: string;
  headersAt: string | null;
  status: number | null;
  responseId: string | null;
  /** The model as the reply names it. */
  replyModel: string | null;
  stopReason: string | null;
  thought: boolean;
  usage: WireUsage | null;
  /** `whole`: the stream was read to its last event. */
  ended: 'open' | 'whole' | 'cut' | 'failed';
  /**
   * When it was `cut`, by the time of day, for a person to read; null for any other end, and absent in
   * a record made before it was kept.
   */
  cutAt?: string | null;
  /** When it ended, however it did, by `clockUs`; null while open, absent in an older record. */
  endedUs?: number | null;
  /** Who cut it; null for any other end, and absent in an older record. */
  cutBy?: CutBy | null;
  /** Booked in the ledger: what it cost when whole, else the most it can have. */
  nanos: number;
}

/** The paths of the Messages API and its base; any other may hold a token. */
const KNOWN_PATHS = ['', '/v1', '/v1/messages'];
/** An address without what may be secret in it: no credentials, query, fragment or unknown path. */
export function addressOf(url: string | URL): string {
  const { host, pathname } = new URL(url);
  const path = pathname.replace(/\/+$/, '');
  return KNOWN_PATHS.includes(path) ? `${host}${path}` : `${host} (path withheld)`;
}
/** The host, with its port, of what `addressOf` gives. */
export const hostOf = (address: string): string => address.split(/[/ ]/)[0] ?? '';

const listOf = (...ranges: readonly [string, number][]): BlockList => {
  const list = new BlockList();
  for (const [net, bits] of ranges) list.addSubnet(net, bits, isIPv6(net) ? 'ipv6' : 'ipv4');
  return list;
};
const LOOPBACK = listOf(['127.0.0.0', 8], ['0.0.0.0', 8], ['::', 127]);
const PRIVATE = listOf(
  ['10.0.0.0', 8],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
  ['169.254.0.0', 16],
  ['100.64.0.0', 10],
  ['fc00::', 7],
  ['fe80::', 10],
);
/**
 * Where an address is, by its parsed host: no provider answers on this machine or a private network.
 * A public name is not looked up, so one that this machine resolves to itself reads as public.
 */
export function networkOf(address: string): 'loopback' | 'private' | 'public' {
  const name = new URL(`http://${hostOf(address)}`).hostname.replace(/^\[|\]$|\.$/g, '');
  if (isIP(name) !== 0) {
    // A list matches an IPv4 address written as IPv6 too.
    const family = isIPv6(name) ? 'ipv6' : 'ipv4';
    return LOOPBACK.check(name, family)
      ? 'loopback'
      : PRIVATE.check(name, family)
        ? 'private'
        : 'public';
  }
  if (/(?:^|\.)localhost$/.test(name)) return 'loopback';
  return !name.includes('.') || /\.(?:local|internal|lan|home\.arpa)$/.test(name)
    ? 'private'
    : 'public';
}

export type Moment = 'left' | 'first_bytes';

export interface Tap {
  readonly fetch: Fetch;
  readonly calls: readonly WireCall[];
  unit: string;
  /** Hears the moments of each request; null for none. */
  hear: ((moment: Moment, call: WireCall) => void) | null;
}

export function asksOf(body: unknown): Asks {
  const b = body as {
    tools?: readonly unknown[];
    output_config?: { format?: { schema?: { required?: readonly string[] } } };
  };
  const required = b.output_config?.format?.schema?.required ?? [];
  if (required.includes('intent')) return 'interpret';
  if (required.includes('items')) return 'judge';
  return (b.tools?.length ?? 0) > 1 ? 'chat' : 'other';
}

const count = (x: unknown): number | null =>
  typeof x === 'number' && Number.isSafeInteger(x) && x >= 0 ? x : null;

/** Reads the events of a stream as its bytes pass; true from the last one on. */
function reader(call: WireCall, clean: (text: string) => string): (bytes: Uint8Array) => boolean {
  const decoder = new TextDecoder();
  let rest = '';
  let raw: Record<string, unknown> = {};
  let whole = false;
  const event = (data: string) => {
    const e = JSON.parse(data) as Record<string, unknown>;
    if (e.type === 'message_start') {
      const message = e.message as {
        id?: unknown;
        model?: unknown;
        usage?: Record<string, unknown>;
      };
      // Scrubbed as the run's record is, so that the two can be matched.
      call.responseId = typeof message.id === 'string' ? clean(message.id) : null;
      call.replyModel = typeof message.model === 'string' ? clean(message.model) : null;
      raw = { ...message.usage };
    } else if (e.type === 'content_block_start') {
      const type = (e.content_block as { type?: unknown } | undefined)?.type;
      if (type === 'thinking' || type === 'redacted_thinking') call.thought = true;
    } else if (e.type === 'message_delta') {
      const stop = (e.delta as { stop_reason?: unknown } | undefined)?.stop_reason;
      if (typeof stop === 'string') call.stopReason = stop;
      // Cumulative: the last one stands.
      raw = { ...raw, ...(e.usage as object | undefined) };
    } else if (e.type === 'message_stop') {
      const details = raw.output_tokens_details as { thinking_tokens?: unknown } | undefined;
      const input = count(raw.input_tokens);
      const output = count(raw.output_tokens);
      const thinking = count(details?.thinking_tokens);
      if (input !== null && output !== null) {
        const cacheWrite = count(raw.cache_creation_input_tokens) ?? 0;
        const cacheRead = count(raw.cache_read_input_tokens) ?? 0;
        call.usage = { input, cacheWrite, cacheRead, output, thinking };
        if ((thinking ?? 0) > 0) call.thought = true;
      }
      whole = true;
    }
  };
  return (bytes) => {
    rest += decoder.decode(bytes, { stream: true });
    const lines = rest.split(/\r?\n/);
    rest = lines.pop() ?? '';
    for (const line of lines) if (line.startsWith('data:')) event(line.slice(5));
    return whole;
  };
}

export interface TapOptions {
  readonly ledger: Ledger;
  /** Takes the endpoint's key out of a text. */
  readonly clean: (text: string) => string;
  readonly fetch?: Fetch;
}

export function createTap({ ledger, clean, ...options }: TapOptions): Tap {
  const send = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const calls: WireCall[] = [];

  async function tapped(input: string | URL | Request, init?: RequestInit): Promise<Response> {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    // The model record costs nothing.
    if ((init?.method ?? 'GET') === 'GET') return send(input, init);
    if (!url.pathname.endsWith('/v1/messages') || typeof init?.body !== 'string') {
      throw new Error('the drills send model requests to /v1/messages only');
    }
    const body = JSON.parse(clean(init.body)) as { model?: unknown };
    if (body.model !== CARD.model) throw new Error(`the drill has no price for this model`);
    const nanos = worstCost(init.body);
    const id = ledger.reserve(nanos, tap.unit);
    const call: WireCall = {
      unit: tap.unit,
      asks: asksOf(body),
      address: clean(addressOf(url)),
      body,
      sentAt: new Date().toISOString(),
      headersAt: null,
      status: null,
      responseId: null,
      replyModel: null,
      stopReason: null,
      thought: false,
      usage: null,
      ended: 'open',
      cutAt: null,
      endedUs: null,
      cutBy: null,
      nanos,
    };
    const end = (how: 'whole' | 'cut' | 'failed') => {
      call.ended = how;
      call.endedUs = clockUs();
    };
    /** The first end stands: what follows a whole reply, or a cut one, changes neither. */
    const cut = (by: CutBy) => {
      if (call.ended !== 'open') return;
      end('cut');
      call.cutAt = new Date().toISOString();
      call.cutBy = by;
    };
    /** Who ended it, by what it ended with: a stopped fetch throws its signal's own reason. */
    const sideOf = (error?: unknown): CutBy => {
      if (init.signal?.aborted !== true) return 'other_side';
      return error === init.signal.reason ? 'this_side' : 'unknown';
    };
    calls.push(call);
    const sent = send(input, init);
    tap.hear?.('left', call);
    let response: Response;
    try {
      response = await sent;
    } catch (error) {
      if (init.signal?.aborted === true) cut(sideOf(error));
      else end('failed');
      throw error;
    }
    call.headersAt = new Date().toISOString();
    call.status = response.status;
    if (!response.ok || response.body === null) {
      end('failed');
      return response;
    }
    const source = response.body.getReader();
    const read = reader(call, clean);
    let first = true;
    const stream = new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          try {
            const { done, value } = await source.read();
            if (done) {
              cut(sideOf());
              return controller.close();
            }
            if (read(value) && call.ended === 'open') {
              end('whole');
              const cost = call.usage === null ? null : handCost(call.usage);
              // Without a usage the card covers, the most it can cost stays booked.
              if (cost !== null) {
                call.nanos = cost;
                ledger.settle(id, cost);
              }
            }
            // Read first: a reply that came in one piece is whole as it is heard.
            if (first) tap.hear?.('first_bytes', call);
            first = false;
            controller.enqueue(value);
          } catch (error) {
            cut(sideOf(error));
            controller.error(error);
          }
        },
        cancel(reason) {
          cut('this_side');
          return source.cancel(reason);
        },
      },
      { highWaterMark: 0 },
    );
    const { status, statusText, headers } = response;
    return new Response(stream, { status, statusText, headers });
  }

  const tap: Tap = { fetch: tapped, calls, unit: 'setup', hear: null };
  return tap;
}
