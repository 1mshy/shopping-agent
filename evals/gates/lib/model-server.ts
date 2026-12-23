// A scripted Messages server on 127.0.0.1, spoken to over real HTTP by the server's own adapter. It
// answers the endpoint probe, the interpret step and the judge while it is up, and can be made
// unreachable (its port closed), silent (it accepts and never answers) or broken (its model record is
// answered as ever, and every model call 503). Where it answers it refuses a key that is not the
// scripted one (401) and a model it does not have (404), as a real server would. The replies have the
// shape of the recordings in evals/wire; nothing here is a model.
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';

export const MODEL = 'claude-haiku-5-5';
/** Not a credential: what the scripted endpoint is saved with. */
export const SCRIPTED_KEY = 'scripted-endpoint-key-0123456789';

export type ServerMode = 'up' | 'closed' | 'hang' | 'error_503';

export interface ModelRequest {
  readonly at: string;
  readonly method: string;
  readonly path: string;
  /** What the drill was doing when it came. */
  readonly phase: string;
  readonly mode: ServerMode;
  /** Whether it carried SCRIPTED_KEY. */
  readonly keyed: boolean;
  /** Its body as sent, or null for one without. */
  readonly body: unknown;
}

export interface ModelServer {
  readonly baseUrl: string;
  readonly requests: readonly ModelRequest[];
  phase: string;
  set(mode: ServerMode): Promise<void>;
  close(): Promise<void>;
}

const RECORD = new URL(
  '../../wire/fixtures/anthropic/claude-haiku-5-5/messages-model-get.json',
  import.meta.url,
);
/** The model record as it was recorded: its capabilities pick the structured-output rung. */
const modelRecord = (): string =>
  (
    JSON.parse(readFileSync(RECORD, 'utf8')) as { response: { chunks: { utf8: string }[] } }
  ).response.chunks
    .map((c) => c.utf8)
    .join('');

const sse = (event: string, data: Record<string, unknown>) =>
  `event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`;

/** A scripted reply: its text, and what a test wants beside it. */
export interface ScriptedReply {
  /** An error status in place of a reply. */
  readonly status?: number;
  readonly text: string;
  /** A tool call after the text: the reply then ends `tool_use`. */
  readonly toolCall?: { readonly name: string; readonly input: object };
  readonly stop?: 'end_turn' | 'max_tokens' | 'refusal';
  /** A thinking block, and this many thinking tokens in the usage. */
  readonly thinkingTokens?: number;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cacheWrite?: number;
  readonly cacheRead?: number;
  readonly headersAfterMs?: number;
  /** Between the start of the stream and the rest of it. */
  readonly restAfterMs?: number;
}

/** One whole streamed reply holding `text`. */
export const streamOf = (text: string): string => eventsOf({ text }).join('');

let replies = 0;
/** The events of a reply: the shapes of evals/wire's recordings, and for a refusal the documented one. */
function eventsOf(r: ScriptedReply): string[] {
  const usage = {
    input_tokens: r.inputTokens ?? 20,
    cache_creation_input_tokens: r.cacheWrite ?? 0,
    cache_read_input_tokens: r.cacheRead ?? 0,
  };
  const thought = r.thinkingTokens !== undefined;
  const at = thought ? 1 : 0;
  const call = r.toolCall;
  replies += 1;
  const signature = { type: 'signature_delta', signature: 'c2NyaXB0ZWQ=' };
  return [
    sse('message_start', {
      message: {
        id: `msg_scripted_${replies}`,
        type: 'message',
        role: 'assistant',
        model: MODEL,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { ...usage, output_tokens: 1 },
      },
    }),
    ...(thought
      ? [
          sse('content_block_start', {
            index: 0,
            content_block: { type: 'thinking', thinking: '', signature: '' },
          }),
          sse('content_block_delta', { index: 0, delta: signature }),
          sse('content_block_stop', { index: 0 }),
        ]
      : []),
    ...(r.stop === 'refusal'
      ? []
      : [
          sse('content_block_start', { index: at, content_block: { type: 'text', text: '' } }),
          sse('content_block_delta', { index: at, delta: { type: 'text_delta', text: r.text } }),
          sse('content_block_stop', { index: at }),
        ]),
    ...(call === undefined
      ? []
      : [
          sse('content_block_start', {
            index: at + 1,
            content_block: {
              type: 'tool_use',
              id: `toolu_scripted_${replies}`,
              name: call.name,
              input: {},
            },
          }),
          sse('content_block_delta', {
            index: at + 1,
            delta: { type: 'input_json_delta', partial_json: JSON.stringify(call.input) },
          }),
          sse('content_block_stop', { index: at + 1 }),
        ]),
    sse('message_delta', {
      delta: {
        stop_reason: r.stop ?? (call === undefined ? 'end_turn' : 'tool_use'),
        stop_sequence: null,
        ...(r.stop === 'refusal'
          ? { stop_details: { type: 'refusal', category: null, explanation: null } }
          : {}),
      },
      usage: {
        ...usage,
        output_tokens: r.outputTokens ?? 7,
        output_tokens_details: { thinking_tokens: r.thinkingTokens ?? 0 },
      },
    }),
    sse('message_stop', {}),
  ];
}

/** What the drill's product is asked as, and the planner's answer to it. */
export const ASKED = 'Acme ZX100';
const PLAN = {
  intent: {
    kind: 'exact',
    name: ASKED,
    brand: 'Acme',
    model: 'ZX100',
    mustHave: [],
    substitutes: [],
    conditions: ['new'],
    packQuantity: null,
    fulfilment: ['delivery', 'pickup'],
  },
  queries: [ASKED, `${ASKED} buy`, `${ASKED} Canada`],
};

/** The reply's text for a request body: the plan, a verdict for every id asked, or one word. */
export function answerTo(body: unknown): string {
  const b = body as {
    messages?: unknown;
    output_config?: { format?: { schema?: { required?: readonly string[] } } };
  };
  const required = b.output_config?.format?.schema?.required ?? [];
  if (required.includes('intent')) return JSON.stringify(PLAN);
  if (required.includes('items')) {
    const ids = [...new Set(JSON.stringify(b.messages ?? '').match(/\bL\d{1,2}\b/g) ?? [])];
    return JSON.stringify({
      items: ids.map((id) => ({
        id,
        relation: 'accessory_or_part',
        differingAttrs: [],
        reason: 'A case for the product, not the product.',
      })),
    });
  }
  return 'ready';
}

async function bodyOf(req: IncomingMessage): Promise<unknown> {
  const parts: Buffer[] = [];
  for await (const part of req) parts.push(part as Buffer);
  const text = Buffer.concat(parts).toString('utf8');
  return text === '' ? null : JSON.parse(text);
}

export async function startModelServer(
  script: (body: unknown) => ScriptedReply = (body) => ({ text: answerTo(body) }),
): Promise<ModelServer> {
  const requests: ModelRequest[] = [];
  const record = modelRecord();
  let mode: ServerMode = 'up';
  let server: Server | null = null;

  async function answer(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = req.url ?? '';
    const keyed = req.headers['x-api-key'] === SCRIPTED_KEY;
    const heard = {
      at: new Date().toISOString(),
      method: req.method ?? '',
      path,
      phase: self.phase,
      mode,
      keyed,
      body: null as unknown,
    };
    requests.push(heard);
    const body = await bodyOf(req);
    heard.body = body;
    if (mode === 'hang') return; // Accepted, and never answered.
    const json = (status: number, text: string) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(text);
    };
    const refuse = (status: number, type: string, message: string) =>
      json(
        status,
        JSON.stringify({ type: 'error', error: { type, message: `scripted: ${message}` } }),
      );
    if (!keyed) return refuse(401, 'authentication_error', 'invalid x-api-key');
    if (req.method === 'GET' && path === `/v1/models/${MODEL}`) return json(200, record);
    if (req.method === 'POST' && path === '/v1/messages') {
      if (mode === 'error_503') return refuse(503, 'api_error', 'the service is unavailable');
      if ((body as { model?: unknown } | null)?.model !== MODEL) {
        return refuse(404, 'not_found_error', 'no such model');
      }
      const reply = script(body);
      if (reply.status !== undefined) {
        return refuse(reply.status, 'overloaded_error', 'overloaded');
      }
      const [start, ...rest] = eventsOf(reply);
      if (reply.headersAfterMs !== undefined) await sleep(reply.headersAfterMs);
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      res.write(start ?? '');
      if (reply.restAfterMs !== undefined) await sleep(reply.restAfterMs);
      res.end(rest.join(''));
      return;
    }
    return refuse(404, 'not_found_error', 'no such path');
  }

  const listen = (port: number) =>
    new Promise<number>((resolve, reject) => {
      const s = createServer((req, res) => {
        answer(req, res).catch(() => res.destroy());
      });
      s.once('error', reject);
      s.listen(port, '127.0.0.1', () => {
        server = s;
        resolve((s.address() as AddressInfo).port);
      });
    });
  const stop = () =>
    new Promise<void>((resolve) => {
      const s = server;
      server = null;
      if (s === null) return resolve();
      s.close(() => resolve());
      s.closeAllConnections();
    });

  const port = await listen(0);
  const self: ModelServer = {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    phase: 'setup',
    async set(next) {
      mode = next;
      if (next === 'closed') await stop();
      else if (server === null) await listen(port);
      else server.closeAllConnections();
    },
    close: stop,
  };
  return self;
}
